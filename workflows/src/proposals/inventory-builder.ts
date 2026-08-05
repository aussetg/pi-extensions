import fs from "node:fs";
import path from "node:path";
import {
  BtrfsNativeHelper,
  type BtrfsDirectoryPathState,
} from "../workspaces/btrfs-native.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  confineBtrfsNormalizedDelta,
  normalizeBtrfsSendDelta,
} from "./btrfs-send-delta.js";
import {
  parseBtrfsNoDataSendFile,
  validateBtrfsNoDataSendParserReceipt,
} from "./btrfs-send-stream.js";
import {
  parseBtrfsNoDataSendBrokerResponse,
  validateBtrfsNoDataSendRequest,
  type BtrfsNoDataSendRequest,
} from "./btrfs-send-request.js";
import {
  normalizeProposalCollectorReceipt,
  type ProposalCollectorReceipt,
} from "./inventory-collection.js";
import {
  createProposalInventoryEvidence,
  type ProposalInventoryEvidence,
} from "./inventory.js";

const STORAGE_UID = 1_000;
const STORAGE_GID = 1_000;
const MAXIMUM_HELPER_BYTES = 16 * 1024 * 1024;

export interface ProposalInventoryBuilderReceipt {
  format: "pi-workflow-proposal-inventory-builder-receipt";
  formatVersion: 1;
  transitionId: string;
  requestHash: string;
  collectorReceiptHash: string;
  parserReceiptHash: string;
  comparisonReceiptHash: string;
  inventoryHash: string;
  protectedSetHash: string;
  artifacts: {
    streamEvidence: string;
    parserReceipt: string;
    normalizedDelta: string;
    comparisonReceipt: string;
    protectedSet: string;
    inventory: string;
  };
  artifactsHash: string;
  parserCredentials: ProposalInventoryParserCredentials;
  parserCredentialsHash: string;
  allArtifactsSynchronized: true;
  evidenceDirectorySynchronized: true;
  completedAt: string;
  productionAdmission: false;
  receiptHash: string;
}

export interface ProposalInventoryParserCredentials {
  format: "pi-workflow-proposal-parser-credentials";
  uid: "1000\t1000\t1000\t1000";
  gid: "1000\t1000\t1000\t1000";
  groups: string;
  noNewPrivileges: "1";
  capabilityMasks: {
    inheritable: "0000000000000000";
    permitted: "0000000000000000";
    effective: "0000000000000000";
    bounding: "0000000000000000";
    ambient: "0000000000000000";
  };
  evidenceHash: string;
}

export interface ProposalInventoryBuildResult extends ProposalInventoryEvidence {
  builderReceipt: ProposalInventoryBuilderReceipt;
  artifactPaths: {
    streamEvidence: string;
    parserReceipt: string;
    normalizedDelta: string;
    comparisonReceipt: string;
    protectedSet: string;
    inventory: string;
    builderReceipt: string;
  };
}

/**
 * Capability-empty parser/comparator. It reads only the bounded stream and
 * exact candidate paths from immutable Q/P through the native descriptor
 * helper. It does not walk either project tree.
 */
export class WorkflowProposalInventoryBuilder {
  readonly helper: BtrfsNativeHelper;

  constructor(readonly stateReader: { path: string; sha256: string }) {
    this.helper = new BtrfsNativeHelper({ helperPath: stateReader.path });
  }

  async build(input: {
    request: BtrfsNoDataSendRequest;
    collectorReceipt: ProposalCollectorReceipt;
    sourcePath: string;
    proposalPath: string;
    streamPath: string;
    evidenceDirectory: string;
    completedAt: string;
    signal?: AbortSignal;
  }): Promise<ProposalInventoryBuildResult> {
    const parserCredentials = await assertParserCredentials();
    const request = validateBtrfsNoDataSendRequest(input.request);
    const collector = normalizeProposalCollectorReceipt(
      input.collectorReceipt,
      request,
    );
    await assertReviewedHelper(this.stateReader);
    const sourcePath = safeAbsolute(input.sourcePath, "source object");
    const proposalPath = safeAbsolute(input.proposalPath, "proposal object");
    const streamPath = safeAbsolute(input.streamPath, "send stream");
    const directory = await openEvidenceDirectory(input.evidenceDirectory);
    const token = request.requestHash.slice("sha256:".length);
    const artifactPaths = {
      streamEvidence: path.join(
        input.evidenceDirectory,
        `stream-evidence-${token}.json`,
      ),
      parserReceipt: path.join(
        input.evidenceDirectory,
        `parser-receipt-${token}.json`,
      ),
      normalizedDelta: path.join(
        input.evidenceDirectory,
        `normalized-delta-${token}.json`,
      ),
      comparisonReceipt: path.join(
        input.evidenceDirectory,
        `comparison-receipt-${token}.json`,
      ),
      protectedSet: path.join(
        input.evidenceDirectory,
        `protected-set-${token}.json`,
      ),
      inventory: path.join(
        input.evidenceDirectory,
        `observed-inventory-${token}.json`,
      ),
      builderReceipt: path.join(
        input.evidenceDirectory,
        `inventory-builder-receipt-${token}.json`,
      ),
    };
    const created: string[] = [];
    try {
      const stream = await openBoundStream(
        streamPath,
        collector,
      );
      const brokerResponse = parseBtrfsNoDataSendBrokerResponse({
        ok: true,
        operation: "send-no-data",
        flags: 9,
        protocolVersion: 1,
        bytes: collector.nativeReceipt.streamBytes,
        sourceRootId: collector.nativeReceipt.broker.sourceRootId,
        targetRootId: collector.nativeReceipt.broker.targetRootId,
      });
      let parserResult;
      try {
        parserResult = await parseBtrfsNoDataSendFile(stream, {
          request,
          brokerResponse,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } finally {
        await stream.close();
      }
      validateBtrfsNoDataSendParserReceipt(parserResult.receipt, {
        request,
        brokerResponse,
        evidence: parserResult.evidence,
      });
      if (
        String(parserResult.receipt.rawStreamBytes)
          !== collector.streamBytes
        || parserResult.receipt.rawStreamSha256
          !== collector.streamSha256
      ) {
        throw new Error("Proposal parser stream hash differs from collection");
      }
      const readState = async (
        side: "source" | "target",
        semanticPath: string,
      ) => await this.helper.inspectImmutablePath({
        rootPath: side === "source" ? sourcePath : proposalPath,
        expectedRoot: side === "source"
          ? request.sourceAuthority
          : request.targetAuthority,
        semanticPath,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const physicalDelta = await normalizeBtrfsSendDelta({
        evidence: parserResult.evidence,
        parserReceipt: parserResult.receipt,
        stateReader: {
          format: "pi-workflow-btrfs-native-state-reader",
          helperSha256: this.stateReader.sha256,
        },
        readState,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const delta = confineBtrfsNormalizedDelta(physicalDelta, {
        evidence: parserResult.evidence,
        parserReceipt: parserResult.receipt,
        projectRelative: request.projectRelative,
      });
      const [sourceRoot, proposalRoot] = await Promise.all([
        inspectProjectRoot(this.helper, {
          rootPath: sourcePath,
          expectedRoot: request.sourceAuthority,
          projectRelative: request.projectRelative,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
        inspectProjectRoot(this.helper, {
          rootPath: proposalPath,
          expectedRoot: request.targetAuthority,
          projectRelative: request.projectRelative,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      ]);
      const inventoryEvidence = createProposalInventoryEvidence({
        request,
        collectorReceipt: collector,
        streamEvidence: parserResult.evidence,
        parserReceipt: parserResult.receipt,
        delta,
        sourceRoot,
        proposalRoot,
        comparedAt: input.completedAt,
      });
      const artifactValues: Array<
        [keyof ProposalInventoryBuilderReceipt["artifacts"], string, unknown]
      > = [
        ["streamEvidence", artifactPaths.streamEvidence, parserResult.evidence],
        ["parserReceipt", artifactPaths.parserReceipt, parserResult.receipt],
        ["normalizedDelta", artifactPaths.normalizedDelta, delta],
        [
          "comparisonReceipt",
          artifactPaths.comparisonReceipt,
          inventoryEvidence.comparisonReceipt,
        ],
        [
          "protectedSet",
          artifactPaths.protectedSet,
          inventoryEvidence.protectedSet,
        ],
        ["inventory", artifactPaths.inventory, inventoryEvidence.inventory],
      ];
      const artifacts = {} as ProposalInventoryBuilderReceipt["artifacts"];
      /*
       * O is written last. Before that point, a crash can leave only inert
       * evidence or H. O itself is always the complete, validated record.
       */
      for (const [name, target, value] of artifactValues) {
        artifacts[name] = await writePrivateJson(target, value);
        created.push(target);
      }
      const artifactsHash = stableHash(artifacts);
      const body = {
        format: "pi-workflow-proposal-inventory-builder-receipt" as const,
        formatVersion: 1 as const,
        transitionId: request.transitionId,
        requestHash: request.requestHash,
        collectorReceiptHash: collector.receiptHash,
        parserReceiptHash: parserResult.receipt.receiptHash,
        comparisonReceiptHash:
          inventoryEvidence.comparisonReceipt.receiptHash,
        inventoryHash: inventoryEvidence.inventory.inventoryHash,
        protectedSetHash:
          inventoryEvidence.protectedSet.protectedSetHash,
        artifacts,
        artifactsHash,
        parserCredentials,
        parserCredentialsHash: parserCredentials.evidenceHash,
        allArtifactsSynchronized: true as const,
        evidenceDirectorySynchronized: true as const,
        completedAt: exactTime(input.completedAt),
        productionAdmission: false as const,
      };
      const builderReceipt: ProposalInventoryBuilderReceipt = {
        ...body,
        receiptHash: stableHash(body),
      };
      await writePrivateJson(artifactPaths.builderReceipt, builderReceipt);
      created.push(artifactPaths.builderReceipt);
      await directory.sync();
      return {
        ...inventoryEvidence,
        builderReceipt,
        artifactPaths,
      };
    } catch (error) {
      /*
       * Only files created by this failed attempt are removed. Existing
       * evidence is never replaced or truncated.
       */
      await Promise.allSettled(created.map(value =>
        fs.promises.unlink(value)));
      await directory.sync().catch(() => undefined);
      throw error;
    } finally {
      await directory.close();
    }
  }
}

async function inspectProjectRoot(
  helper: BtrfsNativeHelper,
  input: {
    rootPath: string;
    expectedRoot: Parameters<
      BtrfsNativeHelper["inspectImmutableRoot"]
    >[0]["expectedRoot"];
    projectRelative: string;
    signal?: AbortSignal;
  },
): Promise<BtrfsDirectoryPathState> {
  const result = input.projectRelative === "."
    ? await helper.inspectImmutableRoot({
        rootPath: input.rootPath,
        expectedRoot: input.expectedRoot,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    : await helper.inspectImmutablePath({
        rootPath: input.rootPath,
        expectedRoot: input.expectedRoot,
        semanticPath: input.projectRelative,
        ...(input.signal ? { signal: input.signal } : {}),
      });
  if (result.kind !== "directory") {
    throw new Error("Proposal project prefix is not an immutable directory");
  }
  return result;
}

export function validateProposalInventoryBuilderReceipt(
  input: unknown,
  binding?: {
    request: BtrfsNoDataSendRequest;
    collectorReceipt: ProposalCollectorReceipt;
  },
): ProposalInventoryBuilderReceipt {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal inventory builder receipt is invalid");
  }
  const value = input as ProposalInventoryBuilderReceipt;
  const keys = [
    "allArtifactsSynchronized",
    "artifacts",
    "artifactsHash",
    "collectorReceiptHash",
    "comparisonReceiptHash",
    "completedAt",
    "evidenceDirectorySynchronized",
    "format",
    "formatVersion",
    "inventoryHash",
    "parserCredentials",
    "parserCredentialsHash",
    "parserReceiptHash",
    "productionAdmission",
    "protectedSetHash",
    "receiptHash",
    "requestHash",
    "transitionId",
  ];
  const artifacts = value.artifacts;
  const credentials = value.parserCredentials;
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-proposal-inventory-builder-receipt"
    || value.formatVersion !== 1
    || !/^transition_[a-f0-9]{32}$/u.test(value.transitionId)
    || ![
      value.requestHash,
      value.collectorReceiptHash,
      value.parserReceiptHash,
      value.comparisonReceiptHash,
      value.inventoryHash,
      value.protectedSetHash,
      value.artifactsHash,
      value.parserCredentialsHash,
      value.receiptHash,
    ].every(hash => /^sha256:[a-f0-9]{64}$/u.test(hash))
    || !artifacts
    || Object.keys(artifacts).sort().join(",")
      !== "comparisonReceipt,inventory,normalizedDelta,parserReceipt,protectedSet,streamEvidence"
    || !Object.values(artifacts).every(hash =>
      /^sha256:[a-f0-9]{64}$/u.test(hash))
    || value.artifactsHash !== stableHash(artifacts)
    || !credentials
    || Object.keys(credentials).sort().join(",")
      !== "capabilityMasks,evidenceHash,format,gid,groups,noNewPrivileges,uid"
    || credentials.format !== "pi-workflow-proposal-parser-credentials"
    || credentials.uid !== "1000\t1000\t1000\t1000"
    || credentials.gid !== "1000\t1000\t1000\t1000"
    || !validSemanticGroups(credentials.groups)
    || credentials.noNewPrivileges !== "1"
    || Object.keys(credentials.capabilityMasks).sort().join(",")
      !== "ambient,bounding,effective,inheritable,permitted"
    || Object.values(credentials.capabilityMasks).some(mask =>
      mask !== "0000000000000000")
    || credentials.evidenceHash !== stableHash(
      (({ evidenceHash: _evidenceHash, ...body }) => body)(credentials),
    )
    || value.parserCredentialsHash !== credentials.evidenceHash
    || value.allArtifactsSynchronized !== true
    || value.evidenceDirectorySynchronized !== true
    || value.productionAdmission !== false
  ) {
    throw new TypeError("Proposal inventory builder receipt is invalid");
  }
  exactTime(value.completedAt);
  const { receiptHash, ...body } = value;
  if (receiptHash !== stableHash(body)) {
    throw new TypeError("Proposal inventory builder receipt hash changed");
  }
  if (binding) {
    const request = validateBtrfsNoDataSendRequest(binding.request);
    const collector = normalizeProposalCollectorReceipt(
      binding.collectorReceipt,
      request,
    );
    if (
      value.transitionId !== request.transitionId
      || value.requestHash !== request.requestHash
      || value.collectorReceiptHash !== collector.receiptHash
    ) {
      throw new TypeError("Proposal builder receipt changed lineage");
    }
  }
  return structuredClone(value);
}

async function assertParserCredentials(): Promise<
  ProposalInventoryParserCredentials
> {
  if ((process.geteuid?.() ?? -1) !== STORAGE_UID) {
    throw new Error("Proposal parser must run as the storage UID");
  }
  const status = await fs.promises.readFile("/proc/self/status", "utf8");
  const fields = Object.fromEntries(status.split("\n").flatMap(line => {
    const index = line.indexOf(":");
    return index < 1
      ? []
      : [[line.slice(0, index), line.slice(index + 1).trim()]];
  }));
  const zero = "0000000000000000";
  if (
    fields.Uid !== "1000\t1000\t1000\t1000"
    || fields.Gid !== "1000\t1000\t1000\t1000"
    || !validSemanticGroups(fields.Groups ?? "")
    || fields.NoNewPrivs !== "1"
    || ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]
      .some(name => fields[name] !== zero)
  ) {
    throw new Error("Proposal parser credentials are not capability-empty");
  }
  const body = {
    format: "pi-workflow-proposal-parser-credentials" as const,
    uid: fields.Uid,
    gid: fields.Gid,
    groups: fields.Groups ?? "",
    noNewPrivileges: fields.NoNewPrivs,
    capabilityMasks: {
      inheritable: fields.CapInh,
      permitted: fields.CapPrm,
      effective: fields.CapEff,
      bounding: fields.CapBnd,
      ambient: fields.CapAmb,
    },
  } as Omit<ProposalInventoryParserCredentials, "evidenceHash">;
  return {
    ...body,
    evidenceHash: stableHash(body),
  };
}

function validSemanticGroups(value: string): boolean {
  const groups = value ? value.split(/\s+/u).filter(Boolean) : [];
  return groups.length <= 256
    && groups.every((group, index) =>
      /^(?:0|[1-9][0-9]{0,9})$/u.test(group)
      && Number(group) <= 0xffff_ffff
      && (index === 0 || Number(groups[index - 1]) < Number(group)));
}

async function assertReviewedHelper(
  input: { path: string; sha256: string },
): Promise<void> {
  const helperPath = safeAbsolute(input.path, "state reader");
  if (!/^sha256:[a-f0-9]{64}$/u.test(input.sha256)) {
    throw new TypeError("Proposal state-reader hash is invalid");
  }
  const handle = await fs.promises.open(
    helperPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const status = await handle.stat();
    if (
      !status.isFile()
      || status.nlink !== 1
      || ![0, 65_534].includes(status.uid)
      || ![0, 65_534].includes(status.gid)
      || (status.mode & 0o022) !== 0
      || (status.mode & 0o111) === 0
      || status.size < 1
      || status.size > MAXIMUM_HELPER_BYTES
      || sha256(await handle.readFile()) !== input.sha256
    ) {
      throw new Error("Reviewed proposal state reader changed");
    }
  } finally {
    await handle.close();
  }
}

async function openBoundStream(
  streamPath: string,
  collector: ProposalCollectorReceipt,
): Promise<fs.promises.FileHandle> {
  const status = await fs.promises.lstat(streamPath, { bigint: true });
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1n
    || status.uid !== BigInt(STORAGE_UID)
    || status.gid !== BigInt(STORAGE_GID)
    || (status.mode & 0o777n) !== 0o600n
    || String(status.dev) !== collector.ready.outputDevice
    || String(status.ino) !== collector.ready.outputInode
    || String(status.size) !== collector.streamBytes
  ) {
    throw new Error("Proposal send stream file is unsafe");
  }
  const handle = await fs.promises.open(
    streamPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  const opened = await handle.stat({ bigint: true });
  if (opened.dev !== status.dev || opened.ino !== status.ino) {
    await handle.close();
    throw new Error("Proposal send stream changed while opening");
  }
  return handle;
}

async function openEvidenceDirectory(
  value: string,
): Promise<fs.promises.FileHandle> {
  const target = safeAbsolute(value, "evidence directory");
  const status = await fs.promises.lstat(target);
  const real = await fs.promises.realpath(target);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== target
    || status.uid !== STORAGE_UID
    || status.gid !== STORAGE_GID
    || (status.mode & 0o777) !== 0o700
  ) {
    throw new Error("Proposal evidence directory is unsafe");
  }
  return await fs.promises.open(
    target,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
}

async function writePrivateJson(
  target: string,
  value: unknown,
): Promise<string> {
  const bytes = Buffer.from(`${stableJson(value)}\n`, "utf8");
  const handle = await fs.promises.open(
    target,
    fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return sha256(bytes);
}

function exactTime(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError("Invalid proposal inventory completion time");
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
