import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  createProposalCollectorReceipt,
  parseProposalCollectorReadyEvidence,
  parseProposalNativeCollectionReceipt,
  proposalCollectorUnitName,
  type ProposalCollectorReceipt,
} from "../proposals/inventory-collection.js";
import {
  validateBtrfsNoDataSendRequest,
  type BtrfsNoDataSendRequest,
} from "../proposals/btrfs-send-request.js";
import {
  inspectFrozenServiceCgroupCredentials,
  inspectUidProcessPopulation,
  ProposalSystemServiceController,
} from "./launcher.js";

const MAXIMUM_CONTROL_LINE_BYTES = 32 * 1024;
const MAXIMUM_DIAGNOSTIC_BYTES = 32 * 1024;
const STORAGE_UID = 1_000;
const STORAGE_GID = 1_000;
const COLLECTOR_UID = 2_000;

export interface ReviewedProposalInventoryBinary {
  path: string;
  sha256: string;
}

export interface ProposalNativeCollectionResult {
  request: BtrfsNoDataSendRequest;
  collectorReceipt: ProposalCollectorReceipt;
  streamPath: string;
  nativeReceiptPath: string;
  boundaryEvidencePath: string;
  collectorReceiptPath: string;
}

/**
 * Root-side descriptor wrapper for collection only. This class never gains
 * privilege, installs a grant, parses the send stream, or traverses project
 * files. Deployment invokes it inside the separately reviewed one-shot root
 * boundary.
 */
export class WorkflowProposalInventoryNativeClient {
  readonly systemd: ProposalSystemServiceController;

  constructor(
    readonly binaries: {
      runner: ReviewedProposalInventoryBinary;
      collector: ReviewedProposalInventoryBinary;
      broker: ReviewedProposalInventoryBinary;
    },
    systemd = new ProposalSystemServiceController(),
  ) {
    this.systemd = systemd;
  }

  async collect(input: {
    request: BtrfsNoDataSendRequest;
    sourcePath: string;
    proposalPath: string;
    streamPath: string;
    nativeReceiptPath: string;
    boundaryEvidencePath: string;
    collectorReceiptPath: string;
    collectedAt: string;
    signal?: AbortSignal;
  }): Promise<ProposalNativeCollectionResult> {
    assertRootBoundary();
    input.signal?.throwIfAborted();
    const request = validateBtrfsNoDataSendRequest(input.request);
    const unit = proposalCollectorUnitName(request.transitionId);
    const [runner, collector, broker] = await Promise.all([
      assertReviewedBinary(this.binaries.runner),
      assertReviewedBinary(this.binaries.collector),
      assertReviewedBinary(this.binaries.broker),
    ]);
    const sourcePath = safeAbsolute(input.sourcePath, "source object");
    const proposalPath = safeAbsolute(input.proposalPath, "proposal object");
    const streamPath = safeAbsolute(input.streamPath, "send stream");
    const nativeReceiptPath = safeAbsolute(
      input.nativeReceiptPath,
      "native collection receipt",
    );
    const collectorReceiptPath = safeAbsolute(
      input.collectorReceiptPath,
      "collector receipt",
    );
    const boundaryEvidencePath = safeAbsolute(
      input.boundaryEvidencePath,
      "collector boundary evidence",
    );
    if (
      new Set([
        streamPath,
        nativeReceiptPath,
        boundaryEvidencePath,
        collectorReceiptPath,
      ]).size !== 4
      || path.dirname(streamPath) !== path.dirname(nativeReceiptPath)
      || path.dirname(streamPath) !== path.dirname(boundaryEvidencePath)
      || path.dirname(streamPath) !== path.dirname(collectorReceiptPath)
    ) {
      throw new TypeError("Proposal collection evidence paths are inconsistent");
    }
    const evidenceDirectory = await openEvidenceDirectory(
      path.dirname(streamPath),
    );
    const [source, proposal] = await Promise.all([
      openExactDirectory(sourcePath, "source object"),
      openExactDirectory(proposalPath, "proposal object"),
    ]);
    const stream = await createStorageFile(streamPath);
    let nativeReceipt: fs.promises.FileHandle | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let childSettlement:
      | Promise<{ code: number | null; signal: NodeJS.Signals | null }>
      | undefined;
    let released = false;
    let collectorInvocationId: string | undefined;
    try {
      nativeReceipt = await createStorageFile(nativeReceiptPath);
      const [streamStatus, receiptStatus] = await Promise.all([
        stream.stat({ bigint: true }),
        nativeReceipt.stat({ bigint: true }),
      ]);
      child = spawn(runner.path, [
        unit,
        collector.path,
        broker.path,
        request.transitionId,
        request.sourceObjectName,
        request.targetObjectName,
        request.policyHash,
        request.sourceAuthority.filesystemUuid,
        request.sourceAuthority.metadataUuid,
        request.sourceAuthority.subvolumeUuid,
        request.sourceAuthority.parentUuid,
        request.targetAuthority.subvolumeUuid,
        request.targetAuthority.parentUuid,
        String(request.maximumStreamBytes),
        String(request.deadlineMilliseconds),
        String(request.pipeCapacityBytes),
        String(streamStatus.dev),
        String(streamStatus.ino),
        String(receiptStatus.dev),
        String(receiptStatus.ino),
      ], {
        cwd: "/",
        stdio: [
          "pipe",
          "pipe",
          "pipe",
          source.fd,
          proposal.fd,
          stream.fd,
          nativeReceipt.fd,
        ],
        env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
      }) as ChildProcessWithoutNullStreams;
      childSettlement = childResult(child);
      trace("runner-spawned");
      const runnerPid = String(requiredPid(child.pid));
      const diagnostics = boundedDiagnostics(child);
      const lines = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
        terminal: false,
      })[Symbol.asyncIterator]();
      const first = await lines.next();
      const readyValue = parseControlLine(first, "collector readiness");
      const ready = parseProposalCollectorReadyEvidence(readyValue, request);
      trace("collector-ready");
      const state = await this.systemd.inspect(unit);
      if (
        !state.mainPid
        || !state.invocationId
        || state.controlGroup !== `/system.slice/${unit}`
        || state.activeState !== "active"
      ) {
        throw new Error("Proposal collector systemd identity is incomplete");
      }
      collectorInvocationId = state.invocationId;
      const frozen = await this.systemd.freeze(unit, state.invocationId);
      trace("collector-frozen");
      if (
        frozen.mainPid !== String(state.mainPid)
        || frozen.pids.length !== 1
        || frozen.pids[0] !== frozen.mainPid
        || ready.namespacePid !== "1"
      ) {
        throw new Error("Proposal collector is not the sole cgroup resident");
      }
      const [credentials, population] = await Promise.all([
        inspectFrozenServiceCgroupCredentials(
          frozen,
          { uid: COLLECTOR_UID, gid: COLLECTOR_UID },
          "/proc",
          this.systemd.cgroupRoot,
        ),
        inspectUidProcessPopulation({
          uid: COLLECTOR_UID,
          expectedControlGroup: frozen.controlGroup,
          checkedAt: input.collectedAt,
        }),
      ]);
      trace("collector-credentials");
      if (
        !population.complete
        || population.outsidePids.length !== 0
        || population.processes.length !== 1
        || population.processes[0]?.pid !== frozen.mainPid
      ) {
        throw new Error("Proposal collector UID population is not exclusive");
      }
      input.signal?.throwIfAborted();
      await this.systemd.thaw(unit, state.invocationId);
      child.stdin.end("release\n");
      released = true;
      trace("collector-released");

      const second = await lines.next();
      const complete = parseControlLine(second, "collection completion");
      trace("runner-complete-event");
      if (
        Object.keys(complete).sort().join(",")
          !== "event,receiptDurable"
        || complete.event !== "complete"
        || complete.receiptDurable !== true
      ) {
        throw new Error("Proposal native collection did not complete");
      }
      const settlement = await childSettlement;
      trace("runner-settled");
      if (
        settlement.code !== 0
        || settlement.signal !== null
        || diagnostics.overflow
        || diagnostics.bytes.length
      ) {
        throw new Error(
          diagnostics.bytes.toString("utf8").trim()
          || `Proposal inventory runner exited ${
            settlement.signal ?? settlement.code ?? "without status"
          }`,
        );
      }
      await Promise.all([
        stream.sync(),
        nativeReceipt.sync(),
      ]);
      await Promise.all([
        stream.close(),
        nativeReceipt.close(),
      ]);
      trace("native-evidence-synchronized");
      nativeReceipt = undefined;
      const [streamAfter, rawNativeReceipt] = await Promise.all([
        fs.promises.lstat(streamPath, { bigint: true }),
        readSingleJson(nativeReceiptPath, MAXIMUM_CONTROL_LINE_BYTES),
      ]);
      const parsedNative = parseProposalNativeCollectionReceipt(
        rawNativeReceipt,
        request,
        {
          outputDevice: String(streamStatus.dev),
          outputInode: String(streamStatus.ino),
          ready,
        },
      );
      trace("native-receipt-validated");
      if (
        streamAfter.dev !== streamStatus.dev
        || streamAfter.ino !== streamStatus.ino
        || streamAfter.size !== BigInt(parsedNative.streamBytes)
        || streamAfter.uid !== BigInt(STORAGE_UID)
        || streamAfter.gid !== BigInt(STORAGE_GID)
        || (streamAfter.mode & 0o777n) !== 0o600n
      ) {
        throw new Error("Proposal collection output identity changed");
      }
      await this.systemd.stopAndCollect(
        unit,
        state.invocationId,
      );
      trace("collector-unit-collected");
      const absent = await inspectUidProcessPopulation({
        uid: COLLECTOR_UID,
        checkedAt: input.collectedAt,
      });
      trace("collector-population-absent");
      if (
        !absent.complete
        || absent.processes.length !== 0
        || absent.outsidePids.length !== 0
        || await processExists(Number(parsedNative.runnerPid))
        || await processExists(Number(runnerPid))
        || await processExists(Number(parsedNative.brokerPid))
        || await processExists(state.mainPid)
      ) {
        throw new Error("Proposal collection authority remains resident");
      }
      const collectorReceipt = createProposalCollectorReceipt({
        request,
        ready,
        nativeReceipt: parsedNative,
        boundaryEvidenceHash: stableHash({
          format: "pi-workflow-proposal-collector-boundary-evidence",
          formatVersion: 1,
          transitionId: request.transitionId,
          frozenCgroup: frozen,
          credentials,
          releasedPopulation: population,
          absentPopulation: absent,
          processAbsence: {
            runnerPid: parsedNative.runnerPid,
            brokerPid: parsedNative.brokerPid,
            collectorHostPid: String(state.mainPid),
            allAbsent: true,
          },
          productionAdmission: false,
        }),
        credentialEvidenceHash: credentials.evidenceHash,
        populationEvidenceHash: population.evidenceHash,
        processAbsence: {
          format: "pi-workflow-proposal-collection-process-absence",
          transitionId: request.transitionId,
          unit,
          runnerPid: parsedNative.runnerPid,
          brokerPid: parsedNative.brokerPid,
          collectorHostPid: String(state.mainPid),
          runnerAbsent: true,
          brokerAbsent: true,
          collectorAbsent: true,
          unitCollected: true,
          checkedAt: input.collectedAt,
        },
        collectedAt: input.collectedAt,
      });
      const boundaryBody = {
        format: "pi-workflow-proposal-collector-boundary-evidence",
        formatVersion: 1,
        transitionId: request.transitionId,
        frozenCgroup: frozen,
        credentials,
        releasedPopulation: population,
        absentPopulation: absent,
        processAbsence: {
          runnerPid: parsedNative.runnerPid,
          brokerPid: parsedNative.brokerPid,
          collectorHostPid: String(state.mainPid),
          allAbsent: true,
        },
        productionAdmission: false,
      };
      if (stableHash(boundaryBody) !== collectorReceipt.boundaryEvidenceHash) {
        throw new Error("Proposal collector boundary evidence changed");
      }
      await writeStorageJsonExclusive(boundaryEvidencePath, {
        ...boundaryBody,
        evidenceHash: collectorReceipt.boundaryEvidenceHash,
      });
      await writeStorageJsonExclusive(
        collectorReceiptPath,
        collectorReceipt,
      );
      await evidenceDirectory.sync();
      trace("collector-receipt-durable");
      input.signal?.throwIfAborted();
      return {
        request,
        collectorReceipt,
        streamPath,
        nativeReceiptPath,
        boundaryEvidencePath,
        collectorReceiptPath,
      };
    } catch (error) {
      if (child && child.exitCode === null) {
        if (!released) child.stdin.end();
        /*
         * After release, never signal away a potentially blocked Btrfs
         * ioctl. Settlement owns cleanup and this wrapper waits for it.
         */
        await childSettlement?.catch(() => undefined);
      }
      await this.systemd.stopAndCollect(
        unit,
        collectorInvocationId,
      ).catch(() => undefined);
      throw error;
    } finally {
      await Promise.allSettled([
        source.close(),
        proposal.close(),
        stream.close(),
        nativeReceipt?.close(),
        evidenceDirectory.close(),
      ].filter((value): value is Promise<void> => value !== undefined));
    }
  }
}

function trace(stage: string): void {
  if (process.env.PI_INVENTORY_TRACE === "1") {
    process.stderr.write(`proposal-inventory:${stage}\n`);
  }
}

async function assertReviewedBinary(
  binary: ReviewedProposalInventoryBinary,
): Promise<ReviewedProposalInventoryBinary> {
  const target = safeAbsolute(binary.path, "reviewed inventory executable");
  if (!/^sha256:[a-f0-9]{64}$/u.test(binary.sha256)) {
    throw new TypeError("Reviewed inventory executable hash is invalid");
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
      || (status.mode & 0o111) === 0
      || sha256(await handle.readFile()) !== binary.sha256
    ) {
      throw new Error(`Reviewed inventory executable changed: ${target}`);
    }
  } finally {
    await handle.close();
  }
  return { path: target, sha256: binary.sha256 };
}

async function openExactDirectory(
  value: string,
  label: string,
): Promise<fs.promises.FileHandle> {
  const status = await fs.promises.lstat(value);
  const real = await fs.promises.realpath(value);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== value
  ) {
    throw new Error(`Unsafe proposal ${label}`);
  }
  const handle = await fs.promises.open(
    value,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
  const opened = await handle.stat();
  if (opened.dev !== status.dev || opened.ino !== status.ino) {
    await handle.close();
    throw new Error(`Proposal ${label} changed while opening`);
  }
  return handle;
}

async function openEvidenceDirectory(
  value: string,
): Promise<fs.promises.FileHandle> {
  const handle = await openExactDirectory(value, "evidence directory");
  const status = await handle.stat();
  if (
    status.uid !== STORAGE_UID
    || status.gid !== STORAGE_GID
    || (status.mode & 0o777) !== 0o700
  ) {
    await handle.close();
    throw new Error("Proposal evidence directory is not private storage");
  }
  return handle;
}

async function createStorageFile(
  value: string,
): Promise<fs.promises.FileHandle> {
  const handle = await fs.promises.open(
    value,
    fs.constants.O_RDWR
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chown(STORAGE_UID, STORAGE_GID);
    await handle.chmod(0o600);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function writeStorageJsonExclusive(
  value: string,
  record: unknown,
): Promise<void> {
  const handle = await createStorageFile(value);
  try {
    await handle.writeFile(`${stableJson(record)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function boundedDiagnostics(
  child: ChildProcessWithoutNullStreams,
): { bytes: Buffer; overflow: boolean } {
  const result = { bytes: Buffer.alloc(0), overflow: false };
  child.stderr.on("data", chunk => {
    const bytes = Buffer.from(chunk);
    const room = MAXIMUM_DIAGNOSTIC_BYTES - result.bytes.length;
    if (bytes.length > room) result.overflow = true;
    if (room > 0) {
      result.bytes = Buffer.concat([result.bytes, bytes.subarray(0, room)]);
    }
  });
  return result;
}

function parseControlLine(
  result: IteratorResult<string>,
  label: string,
): Record<string, unknown> {
  if (
    result.done
    || !result.value
    || Buffer.byteLength(result.value, "utf8") > MAXIMUM_CONTROL_LINE_BYTES
  ) {
    throw new Error(`Proposal ${label} is missing or oversized`);
  }
  try {
    const value: unknown = JSON.parse(result.value);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error();
    }
    const object = value as Record<string, unknown>;
    if (object.event === "error") {
      throw new Error(
        `Proposal native collection rejected at ${
          typeof object.stage === "string" ? object.stage : "unknown"
        } (errno ${
          typeof object.errno === "number" ? object.errno : "unknown"
        })`,
      );
    }
    return object;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Proposal native")) {
      throw error;
    }
    throw new Error(
      `Proposal ${label} is invalid JSON: ${
        JSON.stringify(result.value.slice(0, 512))
      }`,
    );
  }
}

async function readSingleJson(
  value: string,
  maximum: number,
): Promise<unknown> {
  const status = await fs.promises.lstat(value, { bigint: true });
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1n
    || status.uid !== BigInt(STORAGE_UID)
    || status.gid !== BigInt(STORAGE_GID)
    || (status.mode & 0o777n) !== 0o600n
    || status.size < 2n
    || status.size > BigInt(maximum)
  ) {
    throw new Error("Proposal native receipt file is unsafe");
  }
  const bytes = await fs.promises.readFile(value);
  if (
    bytes[bytes.length - 1] !== 0x0a
    || bytes.subarray(0, -1).includes(0x0a)
  ) {
    throw new Error("Proposal native receipt encoding is invalid");
  }
  return JSON.parse(bytes.subarray(0, -1).toString("utf8"));
}

function childResult(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

async function processExists(pid: number): Promise<boolean> {
  try {
    await fs.promises.access(`/proc/${pid}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function requiredPid(value: number | undefined): number {
  if (!value || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Proposal inventory runner PID is unavailable");
  }
  return value;
}

function assertRootBoundary(): void {
  if (
    (process.geteuid?.() ?? -1) !== 1_000
    || (process.getegid?.() ?? -1) !== 1_000
  ) {
    throw new Error(
      "Proposal inventory collection requires the admitted semantic coordinator",
    );
  }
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
