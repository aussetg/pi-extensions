import fs from "node:fs";
import path from "node:path";
import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createInterface } from "node:readline";
import {
  inspectFrozenServiceCgroupCredentials,
  inspectUidProcessPopulation,
  ProposalSystemServiceController,
} from "./launcher.js";
import {
  normalizeNativePublicationReceipt,
  type ProposalPublisher,
  type ProposalPublisherBoundaryEvidence,
  type ProposalPublisherExecution,
  type ProposalProjectionPlan,
} from "../proposals/projection.js";
import { PROPOSAL_PROJECTION_POLICY_HASH } from "../proposals/projection-policy.js";
import {
  proposalPhysicalAuthorityHash,
  type WorkflowProposalBtrfsObject,
} from "../workspaces/btrfs-object-store.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { graftWorkflowProjectView } from "../workspaces/project-prefix-view.js";

const PUBLISHER_UID = 2_000;
const STORAGE_UID = 1_000;
const MAXIMUM_CONTROL_BYTES = 32 * 1024;
const MAXIMUM_DIAGNOSTIC_BYTES = 32 * 1024;
const MAXIMUM_NATIVE_RECEIPT_BYTES = 32 * 1024 * 1024;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;

export interface ReviewedProposalPublisherBinary {
  path: string;
  sha256: string;
}

export interface WorkflowProposalPublisherNativeOptions {
  binaries: {
    runner: ReviewedProposalPublisherBinary;
    publisher: ReviewedProposalPublisherBinary;
    idmap: ReviewedProposalPublisherBinary;
  };
  viewParent: string;
  systemd?: ProposalSystemServiceController;
}

interface PublisherViewReceipt {
  role: "proposal" | "candidate";
  sourceMountId: string;
  viewMountId: string;
  device: string;
  inode: string;
  viewUid: string;
  viewGid: string;
  readOnly: boolean;
}

interface PublisherReady {
  event: "ready";
  transitionId: string;
  selectionId: string;
  namespacePid: string;
  proposalDevice: string;
  proposalInode: string;
  proposalMountId: string;
  candidateDevice: string;
  candidateInode: string;
  candidateMountId: string;
  credentials: "all-five-empty";
  rootIsolation: "private-empty-root";
  proposalReadOnly: true;
  candidateReadOnly: false;
  projectionPolicyHash: string;
}

/**
 * Root-side proposal publisher launcher. It installs no account, grant, set-ID bit, file
 * capability, or persistent daemon. The reviewed helper creates two exact
 * temporary idmapped views; the reviewed runner starts one system service.
 */
export class WorkflowProposalPublisherNativeClient
implements ProposalPublisher {
  readonly systemd: ProposalSystemServiceController;
  readonly viewParent: string;

  constructor(readonly options: WorkflowProposalPublisherNativeOptions) {
    this.systemd = options.systemd ?? new ProposalSystemServiceController();
    this.viewParent = path.resolve(options.viewParent);
  }

  async publish(input: {
    plan: ProposalProjectionPlan;
    planBytes: Buffer;
    publicationAttemptId: string;
    proposal: {
      binding: Parameters<ProposalPublisher["publish"]>[0]["proposal"]["binding"];
      receipt: Parameters<ProposalPublisher["publish"]>[0]["proposal"]["receipt"];
      path: string;
    };
    candidate: WorkflowProposalBtrfsObject;
    auxiliaryRoots?: Parameters<ProposalPublisher["publish"]>[0][
      "auxiliaryRoots"
    ];
    projectRelative?: string;
    evidenceDirectory: string;
    completedAt: string;
    signal?: AbortSignal;
  }): Promise<ProposalPublisherExecution> {
    assertRootBoundary();
    input.signal?.throwIfAborted();
    if (
      input.plan.projectionPolicyHash !== PROPOSAL_PROJECTION_POLICY_HASH
      || input.plan.proposalObjectId !== input.proposal.binding.objectId
      || input.plan.candidateBindingHash
        !== input.candidate.binding.bindingHash
      || input.proposal.receipt.bindingHash
        !== input.proposal.binding.bindingHash
      || !/^publication_[a-f0-9]{32}$/u.test(
        input.publicationAttemptId,
      )
    ) {
      throw new Error("Publisher input changed exact plan authority");
    }
    const [runner, publisher, idmap] = await Promise.all([
      assertReviewedBinary(this.options.binaries.runner),
      assertReviewedBinary(this.options.binaries.publisher),
      assertReviewedBinary(this.options.binaries.idmap),
    ]);
    const objectParent = path.dirname(input.proposal.path);
    if (
      path.dirname(input.candidate.path) !== objectParent
      || path.basename(input.proposal.path)
        !== input.proposal.binding.objectId
      || path.basename(input.candidate.path)
        !== input.candidate.objectId
    ) {
      throw new Error("Publisher objects do not share one exact parent");
    }
    await this.prepareViewParent();
    const privateRoot = path.join(
      this.viewParent,
      `root-${input.publicationAttemptId}`,
    );
    await createPrivatePublisherRoot(privateRoot);
    const planPath = path.join(input.evidenceDirectory, "plan.wire");
    const nativeReceiptPath = path.join(
      input.evidenceDirectory,
      "native-receipt.json",
    );
    const boundaryPath = path.join(
      input.evidenceDirectory,
      "publisher-boundary.json",
    );
    const planHandle = await openExactPlan(planPath, input.planBytes)
      .catch(async error => {
        await removePrivatePublisherRoot(privateRoot);
        throw error;
      });
    const receiptHandle = await createStorageFile(nativeReceiptPath)
      .catch(async error => {
        await planHandle.close().catch(() => undefined);
        await removePrivatePublisherRoot(privateRoot);
        throw error;
      });
    let proposalView: PublisherViewReceipt | undefined;
    let candidateView: PublisherViewReceipt | undefined;
    let runnerProcess: ChildProcessWithoutNullStreams | undefined;
    let runnerSettlement:
      | Promise<{ code: number | null; signal: NodeJS.Signals | null }>
      | undefined;
    let invocationId: string | undefined;
    let privateRootRemoved = false;
    const unit = proposalPublisherUnitName(
      input.plan.transitionId,
      input.plan.selectionId,
    );
    try {
      proposalView = await this.createView({
        idmap,
        role: "proposal",
        objectParent,
        objectId: input.proposal.binding.objectId,
        authority: input.proposal.receipt.authority,
        expectedReadOnly: true,
        projectRelative: input.projectRelative ?? ".",
        signal: input.signal,
      });
      candidateView = await this.createView({
        idmap,
        role: "candidate",
        objectParent,
        objectId: input.candidate.objectId,
        authority: input.candidate.authority,
        expectedReadOnly: false,
        projectRelative: input.projectRelative ?? ".",
        signal: input.signal,
      });
      for (const root of input.auxiliaryRoots ?? []) {
        const proposal = root.proposal;
        const candidate = root.candidate;
        const semanticPath = input.projectRelative === "."
          || input.projectRelative === undefined
          ? root.semanticPath
          : path.posix.join(input.projectRelative, root.semanticPath);
        await graftWorkflowProjectView({
          helperPath: idmap.path,
          role: "proposal",
          targetRoot: path.join(this.viewParent, "proposal"),
          targetMountId: proposalView.viewMountId,
          source: {
            semanticPath,
            objectParent: path.dirname(proposal.path),
            objectId: proposal.objectId,
            projectRelative: root.projectRelative,
            inspection: proposal.inspection,
          },
          ...(input.signal ? { signal: input.signal } : {}),
        });
        await graftWorkflowProjectView({
          helperPath: idmap.path,
          role: "candidate",
          targetRoot: path.join(this.viewParent, "candidate"),
          targetMountId: candidateView.viewMountId,
          source: {
            semanticPath,
            objectParent: path.dirname(candidate.path),
            objectId: candidate.objectId,
            projectRelative: root.projectRelative,
            inspection: candidate.inspection,
          },
          ...(input.signal ? { signal: input.signal } : {}),
        });
      }
      const [planStatus, receiptStatus] = await Promise.all([
        planHandle.stat({ bigint: true }),
        receiptHandle.stat({ bigint: true }),
      ]);
      runnerProcess = spawn(runner.path, [
        unit,
        path.join(this.viewParent, "proposal"),
        path.join(this.viewParent, "candidate"),
        publisher.path,
        input.plan.transitionId,
        input.plan.selectionId,
        input.publicationAttemptId,
        input.plan.manifestHash,
        PROPOSAL_PROJECTION_POLICY_HASH,
        input.plan.wireSha256,
        input.proposal.binding.objectId,
        input.candidate.objectId,
        ...publisherAuthorityArguments(input.proposal.receipt.authority),
        ...publisherAuthorityArguments(input.candidate.authority),
        proposalView.viewMountId,
        proposalView.device,
        proposalView.inode,
        candidateView.viewMountId,
        candidateView.device,
        candidateView.inode,
        String(planStatus.dev),
        String(planStatus.ino),
        String(receiptStatus.dev),
        String(receiptStatus.ino),
        privateRoot,
        input.projectRelative ?? ".",
      ], {
        cwd: "/",
        stdio: [
          "pipe",
          "pipe",
          "pipe",
          planHandle.fd,
          receiptHandle.fd,
        ],
        env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
        ...(input.signal ? { signal: input.signal } : {}),
      }) as ChildProcessWithoutNullStreams;
      runnerSettlement = childResult(runnerProcess);
      const diagnostics = boundedDiagnostics(runnerProcess);
      const lines = createInterface({
        input: runnerProcess.stdout,
        crlfDelay: Infinity,
        terminal: false,
      })[Symbol.asyncIterator]();
      const first = await lines.next();
      const ready = parseReady(first, input.plan, {
        proposal: proposalView,
        candidate: candidateView,
      });
      const systemdState = await this.systemd.inspect(unit);
      if (
        !systemdState.mainPid
        || !systemdState.invocationId
        || systemdState.controlGroup !== `/system.slice/${unit}`
        || systemdState.activeState !== "active"
      ) {
        throw new Error("Publisher systemd identity is incomplete");
      }
      invocationId = systemdState.invocationId;
      const frozen = await this.systemd.freeze(
        unit,
        systemdState.invocationId,
      );
      if (
        frozen.mainPid !== String(systemdState.mainPid)
        || frozen.pids.length !== 1
        || frozen.pids[0] !== frozen.mainPid
        || ready.namespacePid !== "1"
      ) {
        throw new Error("Publisher is not the sole frozen cgroup resident");
      }
      const [credentials, population] = await Promise.all([
        inspectFrozenServiceCgroupCredentials(
          frozen,
          { uid: PUBLISHER_UID, gid: PUBLISHER_UID },
          "/proc",
          this.systemd.cgroupRoot,
        ),
        inspectUidProcessPopulation({
          uid: PUBLISHER_UID,
          expectedControlGroup: frozen.controlGroup,
          checkedAt: input.completedAt,
        }),
      ]);
      if (
        !population.complete
        || population.outsidePids.length !== 0
        || population.processes.length !== 1
        || population.processes[0]?.pid !== frozen.mainPid
      ) {
        throw new Error("Publisher UID population is not exclusive");
      }
      input.signal?.throwIfAborted();
      await this.systemd.thaw(unit, systemdState.invocationId);
      runnerProcess.stdin.end("release\n");

      const second = await lines.next();
      const complete = parseControlLine(second, "publisher completion");
      if (
        Object.keys(complete).sort().join(",") !==
          "event,receiptDurable"
        || complete.event !== "complete"
        || complete.receiptDurable !== true
      ) {
        throw new Error(
          `Publisher runner did not complete durably: ${
            stableJson({
              complete,
              projectRelative: input.projectRelative ?? ".",
            })
          }`,
        );
      }
      const settlement = await runnerSettlement;
      if (
        settlement.code !== 0
        || settlement.signal !== null
        || diagnostics.overflow
        || diagnostics.bytes.length !== 0
      ) {
        throw new Error(
          diagnostics.bytes.toString("utf8").trim()
          || `Publisher runner exited ${
            settlement.signal ?? settlement.code ?? "without status"
          }`,
        );
      }
      await receiptHandle.sync();
      await receiptHandle.close();
      await planHandle.close();
      const nativeBytes = await readExactReceipt(nativeReceiptPath);
      const nativeReceipt = normalizeNativePublicationReceipt(
        JSON.parse(nativeBytes.toString("utf8")),
        {
          plan: input.plan,
          publicationAttemptId: input.publicationAttemptId,
          candidate: input.candidate,
        },
      );
      if (
        nativeReceipt.publisherNamespacePid !== "1"
        || nativeReceipt.proposalSubvolumeId
          !== input.proposal.receipt.authority.subvolumeId
      ) {
        throw new Error("Publisher receipt changed physical roots");
      }
      await this.systemd.stopAndCollect(
        unit,
        systemdState.invocationId,
      );
      invocationId = undefined;
      const absent = await inspectUidProcessPopulation({
        uid: PUBLISHER_UID,
        checkedAt: input.completedAt,
      });
      if (
        !absent.complete
        || absent.processes.length !== 0
        || absent.outsidePids.length !== 0
        || await processExists(systemdState.mainPid)
        || await processExists(runnerProcess.pid ?? -1)
      ) {
        throw new Error("Publisher authority remains resident");
      }
      const detachedMountEvidence = {
        proposal: structuredClone(proposalView),
        candidate: structuredClone(candidateView),
      };
      await this.detachView(idmap, proposalView);
      proposalView = undefined;
      await this.detachView(idmap, candidateView);
      candidateView = undefined;
      const boundaryBody = {
        format: "pi-workflow-publisher-boundary-evidence" as const,
        formatVersion: 1 as const,
        transitionId: input.plan.transitionId,
        selectionId: input.plan.selectionId,
        publicationAttemptId: input.publicationAttemptId,
        unit,
        publisherHostPid: String(systemdState.mainPid),
        publisherExecutableHash: publisher.sha256,
        runnerExecutableHash: runner.sha256,
        idmapExecutableHash: idmap.sha256,
        candidateAuthorityHash:
          proposalPhysicalAuthorityHash(input.candidate.authority),
        planHash: input.plan.planHash,
        planSha256: input.plan.wireSha256,
        nativeReceiptHash: sha256(nativeBytes),
        credentialsHash: credentials.evidenceHash,
        mountEvidenceHash: stableHash({
          format: "pi-workflow-publisher-mount-evidence",
          detached: detachedMountEvidence,
          namespace: {
            proposal: readyMount(ready, "proposal"),
            candidate: readyMount(ready, "candidate"),
          },
          rootIsolation: ready.rootIsolation,
        }),
        projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
        publisherAbsent: true as const,
        unitCollected: true as const,
        viewsDetached: true as const,
        writesConfinedToManifest: true as const,
        checkedAt: exactTime(input.completedAt),
        productionAdmission: false as const,
      };
      const boundaryEvidence: ProposalPublisherBoundaryEvidence = {
        ...boundaryBody,
        evidenceHash: stableHash({
          format: "pi-workflow-publisher-boundary-evidence-hash",
          value: boundaryBody,
        }),
      };
      await writeStorageJsonExclusive(boundaryPath, boundaryEvidence);
      await this.retirePrivateRoot(idmap, privateRoot);
      privateRootRemoved = true;
      return { nativeReceipt, boundaryEvidence };
    } catch (error) {
      if (runnerProcess && runnerProcess.exitCode === null) {
        runnerProcess.stdin.end();
        await runnerSettlement?.catch(() => undefined);
      }
      await this.systemd.stopAndCollect(unit, invocationId)
        .catch(() => undefined);
      throw error;
    } finally {
      await Promise.allSettled([
        planHandle.close(),
        receiptHandle.close(),
      ]);
      if (proposalView) {
        await this.detachView(idmap, proposalView)
          .catch(() => undefined);
      }
      if (candidateView) {
        await this.detachView(idmap, candidateView)
          .catch(() => undefined);
      }
      if (!privateRootRemoved) {
        await this.retirePrivateRoot(idmap, privateRoot)
          .catch(() => undefined);
      }
    }
  }

  private async prepareViewParent(): Promise<void> {
    await ensureRootDirectory(this.viewParent, 0o711);
    await ensureRootDirectory(path.join(this.viewParent, "proposal"), 0o700);
    await ensureRootDirectory(path.join(this.viewParent, "candidate"), 0o700);
  }

  private async createView(input: {
    idmap: ReviewedProposalPublisherBinary;
    role: PublisherViewReceipt["role"];
    objectParent: string;
    objectId: string;
    authority: WorkflowProposalBtrfsObject["authority"];
    expectedReadOnly: boolean;
    projectRelative: string;
    signal?: AbortSignal;
  }): Promise<PublisherViewReceipt> {
    const result = await runNative(input.idmap.path, [
      "create",
      input.role,
      input.objectParent,
      input.objectId,
      this.viewParent,
      ...idmapAuthorityArguments(input.authority),
    ], input.signal);
    const receipt = parseViewReceipt(result, input.role);
    if (
      receipt.readOnly !== input.expectedReadOnly
      || !(
        (
          receipt.viewUid === String(PUBLISHER_UID)
          && receipt.viewGid === String(PUBLISHER_UID)
        )
        || (
          receipt.viewUid === "0"
          && receipt.viewGid === "0"
        )
      )
    ) {
      throw new Error(`Publisher ${input.role} view changed authority`);
    }
    return receipt;
  }

  private async detachView(
    idmap: ReviewedProposalPublisherBinary,
    view: PublisherViewReceipt,
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await runNative(idmap.path, [
      "detach",
      view.role,
      this.viewParent,
      view.viewMountId,
    ], signal);
    if (
      result.ok !== true
      || result.operation !== "detach"
      || result.role !== view.role
      || result.mountId !== view.viewMountId
      || result.productionAdmission !== false
    ) {
      throw new Error(`Publisher ${view.role} view detach changed identity`);
    }
  }

  private async retirePrivateRoot(
    idmap: ReviewedProposalPublisherBinary,
    target: string,
  ): Promise<void> {
    let result: Record<string, unknown> | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        result = await runNative(idmap.path, [
          "retire-private-root",
          path.dirname(target),
          path.basename(target),
        ]);
        break;
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    if (!result) throw lastError;
    if (
      result.ok !== true
      || result.operation !== "retire-private-root"
      || !Number.isSafeInteger(result.entryCount)
      || Number(result.entryCount) < 0
      || result.productionAdmission !== false
    ) {
      throw new Error("Publisher private root retirement changed identity");
    }
  }
}

export function proposalPublisherUnitName(
  transitionId: string,
  selectionId: string,
): string {
  if (
    !/^transition_[a-f0-9]{32}$/u.test(transitionId)
    || !/^selection_[a-f0-9]{32}$/u.test(selectionId)
  ) {
    throw new TypeError("Publisher unit identity is invalid");
  }
  return `pi-workflow-publisher-${
    transitionId.slice("transition_".length)
  }-${selectionId.slice("selection_".length, "selection_".length + 8)}.service`;
}

function parseViewReceipt(
  input: Record<string, unknown>,
  role: PublisherViewReceipt["role"],
): PublisherViewReceipt {
  const expected = [
    "device",
    "deviceMajor",
    "deviceMinor",
    "inode",
    "ok",
    "operation",
    "productionAdmission",
    "readOnly",
    "role",
    "sourceGid",
    "sourceMountId",
    "sourceUid",
    "viewGid",
    "viewMountId",
    "viewUid",
  ];
  if (
    Object.keys(input).sort().join(",") !== expected.sort().join(",")
    || input.ok !== true
    || input.operation !== "create"
    || input.role !== role
    || input.productionAdmission !== false
    || typeof input.readOnly !== "boolean"
  ) {
    throw new Error(`Publisher ${role} idmap receipt is invalid`);
  }
  return {
    role,
    sourceMountId: decimal(input.sourceMountId, "source mount"),
    viewMountId: decimal(input.viewMountId, "view mount"),
    device: decimal(input.device, "view device"),
    inode: decimal(input.inode, "view inode"),
    viewUid: decimal(input.viewUid, "view UID"),
    viewGid: decimal(input.viewGid, "view GID"),
    readOnly: input.readOnly,
  };
}

function parseReady(
  result: IteratorResult<string>,
  plan: ProposalProjectionPlan,
  views: {
    proposal: PublisherViewReceipt;
    candidate: PublisherViewReceipt;
  },
): PublisherReady {
  const value = parseControlLine(result, "publisher readiness");
  const expected = [
    "candidateDevice",
    "candidateInode",
    "candidateMountId",
    "candidateReadOnly",
    "credentials",
    "event",
    "namespacePid",
    "projectionPolicyHash",
    "proposalDevice",
    "proposalInode",
    "proposalMountId",
    "proposalReadOnly",
    "rootIsolation",
    "selectionId",
    "transitionId",
  ];
  if (
    Object.keys(value).sort().join(",") !== expected.sort().join(",")
    || value.event !== "ready"
    || value.transitionId !== plan.transitionId
    || value.selectionId !== plan.selectionId
    || value.namespacePid !== "1"
    || value.credentials !== "all-five-empty"
    || value.rootIsolation !== "private-empty-root"
    || value.proposalReadOnly !== true
    || value.candidateReadOnly !== false
    || value.projectionPolicyHash !== PROPOSAL_PROJECTION_POLICY_HASH
    || value.proposalDevice !== views.proposal.device
    || value.proposalInode !== views.proposal.inode
    || value.candidateDevice !== views.candidate.device
    || value.candidateInode !== views.candidate.inode
  ) {
    throw new Error(
      `Publisher readiness changed mount or policy authority: ${
        stableJson({ value, views })
      }`,
    );
  }
  for (const field of [
    "proposalMountId",
    "candidateMountId",
  ] as const) {
    decimal(value[field], `publisher ${field}`);
  }
  return value as unknown as PublisherReady;
}

function readyMount(
  ready: PublisherReady,
  role: "proposal" | "candidate",
): Record<string, string | boolean> {
  return role === "proposal"
    ? {
        role,
        device: ready.proposalDevice,
        inode: ready.proposalInode,
        mountId: ready.proposalMountId,
        readOnly: ready.proposalReadOnly,
      }
    : {
        role,
        device: ready.candidateDevice,
        inode: ready.candidateInode,
        mountId: ready.candidateMountId,
        readOnly: ready.candidateReadOnly,
      };
}

async function assertReviewedBinary(
  input: ReviewedProposalPublisherBinary,
): Promise<ReviewedProposalPublisherBinary> {
  const target = safeAbsolute(input.path, "publisher executable");
  if (!/^sha256:[a-f0-9]{64}$/u.test(input.sha256)) {
    throw new TypeError("Publisher executable hash is invalid");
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
      || sha256(await handle.readFile()) !== input.sha256
    ) {
      throw new Error(`Reviewed publisher executable changed: ${target}`);
    }
  } finally {
    await handle.close();
  }
  return { path: target, sha256: input.sha256 };
}

async function openExactPlan(
  target: string,
  expected: Buffer,
): Promise<fs.promises.FileHandle> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const status = await handle.stat();
    const bytes = await fs.promises.readFile(target);
    if (
      !status.isFile()
      || status.nlink !== 1
      || status.uid !== STORAGE_UID
      || status.gid !== STORAGE_UID
      || (status.mode & 0o777) !== 0o400
      || !bytes.equals(expected)
    ) {
      throw new Error("Publisher plan file changed exact bytes");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function createStorageFile(
  target: string,
): Promise<fs.promises.FileHandle> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDWR
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chown(STORAGE_UID, STORAGE_UID);
    await handle.chmod(0o600);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readExactReceipt(target: string): Promise<Buffer> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.uid !== STORAGE_UID
    || status.gid !== STORAGE_UID
    || (status.mode & 0o777) !== 0o600
    || status.size < 2
    || status.size > MAXIMUM_NATIVE_RECEIPT_BYTES
  ) {
    throw new Error("Publisher native receipt is unsafe");
  }
  const bytes = await fs.promises.readFile(target);
  if (
    bytes.length !== status.size
    || !bytes.equals(Buffer.from(bytes.toString("utf8"), "utf8"))
    || !bytes.toString("utf8").endsWith("\n")
  ) {
    throw new Error("Publisher native receipt encoding is invalid");
  }
  return bytes;
}

async function writeStorageJsonExclusive(
  target: string,
  value: unknown,
): Promise<void> {
  const handle = await createStorageFile(target);
  try {
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    await handle.sync();
    await handle.chmod(0o400);
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(path.dirname(target), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function ensureRootDirectory(
  target: string,
  mode: number,
): Promise<void> {
  try {
    await fs.promises.mkdir(target, { mode });
    await fs.promises.chmod(target, mode);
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
    || status.uid !== STORAGE_UID
    || status.gid !== STORAGE_UID
    || (status.mode & 0o7777) !== mode
  ) {
    throw new Error(`Publisher view directory is unsafe: ${target}`);
  }
}

async function createPrivatePublisherRoot(target: string): Promise<void> {
  try {
    await ensureRootDirectory(target, 0o755);
    await ensureRootDirectory(path.join(target, "proposal"), 0o755);
    await ensureRootDirectory(
      path.join(target, "proposal-authority"),
      0o755,
    );
    await ensureRootDirectory(path.join(target, "candidate"), 0o755);
    await ensureRootDirectory(
      path.join(target, "candidate-authority"),
      0o755,
    );
    await ensureRootDirectory(path.join(target, "empty"), 0o755);
    await ensureRootEmptyFile(path.join(target, "publisher"), 0o555);
  } catch (error) {
    await removePrivatePublisherRoot(target).catch(() => undefined);
    throw error;
  }
}

async function removePrivatePublisherRoot(target: string): Promise<void> {
  await fs.promises.rm(target, {
    recursive: true,
    force: true,
  });
}

async function ensureRootEmptyFile(
  target: string,
  mode: number,
): Promise<void> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(target, "wx", mode);
    await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await handle?.close();
  }
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || real !== target
    || status.uid !== STORAGE_UID
    || status.gid !== STORAGE_UID
    || status.nlink !== 1
    || status.size !== 0
    || (status.mode & 0o7777) !== mode
  ) {
    throw new Error(`Publisher root file is unsafe: ${target}`);
  }
}

async function runNative(
  executable: string,
  args: string[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const child = spawn(executable, args, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    ...(signal ? { signal } : {}),
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let outputBytes = 0;
  let errorBytes = 0;
  child.stdout.on("data", chunk => {
    const bytes = Buffer.from(chunk);
    outputBytes += bytes.length;
    if (outputBytes <= MAXIMUM_CONTROL_BYTES) stdout.push(bytes);
  });
  child.stderr.on("data", chunk => {
    const bytes = Buffer.from(chunk);
    errorBytes += bytes.length;
    if (errorBytes <= MAXIMUM_DIAGNOSTIC_BYTES) stderr.push(bytes);
  });
  const result = await childResult(child);
  if (
    result.code !== 0
    || result.signal !== null
    || outputBytes > MAXIMUM_CONTROL_BYTES
    || errorBytes > MAXIMUM_DIAGNOSTIC_BYTES
  ) {
    throw new Error(
      Buffer.concat(stderr).toString("utf8").trim()
      || Buffer.concat(stdout).toString("utf8").trim()
      || `Publisher native helper failed ${
        result.signal ?? result.code ?? "without status"
      }`,
    );
  }
  const text = Buffer.concat(stdout).toString("utf8");
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) {
    throw new Error("Publisher native helper output is invalid");
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Publisher native helper result is invalid");
  }
  return value as Record<string, unknown>;
}

function boundedDiagnostics(child: ChildProcessWithoutNullStreams): {
  bytes: Buffer;
  overflow: boolean;
} {
  const result = { bytes: Buffer.alloc(0), overflow: false };
  child.stderr.on("data", chunk => {
    if (result.overflow) return;
    const bytes = Buffer.from(chunk);
    if (result.bytes.length + bytes.length > MAXIMUM_DIAGNOSTIC_BYTES) {
      result.overflow = true;
      result.bytes = Buffer.concat([
        result.bytes,
        bytes.subarray(
          0,
          Math.max(0, MAXIMUM_DIAGNOSTIC_BYTES - result.bytes.length),
        ),
      ]);
      return;
    }
    result.bytes = Buffer.concat([result.bytes, bytes]);
  });
  return result;
}

function childResult(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function parseControlLine(
  result: IteratorResult<string>,
  label: string,
): Record<string, unknown> {
  if (result.done || Buffer.byteLength(result.value, "utf8")
    > MAXIMUM_CONTROL_BYTES) {
    throw new Error(`${label} is missing or oversized`);
  }
  const value: unknown = JSON.parse(result.value);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value as Record<string, unknown>;
}

function publisherAuthorityArguments(
  authority: WorkflowProposalBtrfsObject["authority"],
): string[] {
  return [
    authority.filesystemUuid,
    authority.metadataUuid,
    authority.subvolumeUuid,
    authority.parentUuid,
    authority.subvolumeId,
  ];
}

function idmapAuthorityArguments(
  authority: WorkflowProposalBtrfsObject["authority"],
): string[] {
  return [
    authority.filesystemUuid,
    authority.metadataUuid,
    authority.subvolumeUuid,
    authority.parentUuid,
    authority.receivedUuid,
    authority.subvolumeId,
  ];
}

function decimal(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !DECIMAL.test(value)
    || BigInt(value) > 0xffff_ffff_ffff_ffffn
  ) {
    throw new Error(`Publisher ${label} is invalid`);
  }
  return value;
}

function safeAbsolute(value: string, label: string): string {
  const target = path.resolve(value);
  if (
    target !== value
    || target === "/"
    || value.endsWith("/")
    || value.split(path.sep).some(component =>
      component === "." || component === "..")
  ) {
    throw new TypeError(`Unsafe ${label} path`);
  }
  return target;
}

function exactTime(value: string): string {
  if (
    !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError("Publisher evidence time is invalid");
  }
  return value;
}

async function processExists(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    await fs.promises.access(`/proc/${pid}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertRootBoundary(): void {
  if (
    process.geteuid?.() !== 1_000
    || process.getegid?.() !== 1_000
  ) {
    throw new Error(
      "Proposal publisher native client requires the admitted semantic coordinator",
    );
  }
}
