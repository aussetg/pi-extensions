import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import type {
  AgentWorkspaceHandle,
} from "../agents/executor.js";
import {
  WorkflowArtifactStore,
} from "../artifacts/store.js";
import {
  SandboxedCommandExecutor,
} from "../commands/executor.js";
import type {
  WorkflowRunDatabase,
} from "../persistence/run-database.js";
import type {
  SafetyConfiguration,
} from "../runtime/durable-types.js";
import type {
  WorkflowStaticEffectResources,
} from "../runtime/effect-adapters.js";
import {
  DurableWorkflowProposalWriter,
  WorkflowWriterRequestJournal,
} from "../systemd/proposal-writer.js";
import {
  createProposalWriterLaunchPlan,
  normalizeProposalWriterLaunchPlan,
} from "../systemd/proposal-writer-lifecycle.js";
import {
  WorkflowProposalWriterCaptureController,
  WorkflowProposalWriterLaunchController,
  WorkflowProposalWriterNativeClient,
  removeProposalWriterControlPipes,
} from "../systemd/proposal-writer-native.js";
import {
  inspectUidProcessPopulation,
  SystemdSystemWriterController,
} from "../systemd/launcher.js";
import {
  WorkflowProposalInventoryNativeClient,
  type ReviewedProposalInventoryBinary,
} from "../systemd/proposal-inventory-native.js";
import {
  WorkflowProposalInventoryParserClient,
} from "../systemd/proposal-inventory-parser.js";
import {
  WorkflowProposalPublisherNativeClient,
} from "../systemd/proposal-publisher-native.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  btrfsPhysicalAuthority,
  BtrfsNativeHelper,
} from "../workspaces/btrfs-native.js";
import {
  WorkflowCompositeProposalObjectStore,
} from "../workspaces/auxiliary-root-runtime.js";
import {
  createWorkflowProjectPrefixView,
  graftWorkflowProjectView,
} from "../workspaces/project-prefix-view.js";
import {
  WorkflowProposalBtrfsPhysicalObserver,
  type WorkflowProposalBtrfsObject,
} from "../workspaces/btrfs-object-store.js";
import {
  createBtrfsNoDataSendRequest,
} from "./btrfs-send-request.js";
import {
  createProposalObservedInventory,
  createProposalProtectedSet,
  normalizeProposalObservedInventory,
  normalizeProposalProtectedSet,
  PROPOSAL_PROCESS_ROLES,
} from "./handoff-contract.js";
import type {
  ProposalObservedInventory,
  ProposalProtectedSet,
  ProposalTransitionState,
} from "./handoff-types.js";
import {
  BtrfsProposalProjectionInspector,
  type ProposalPublishedArtifacts,
  type ProposalPublisher,
} from "./projection.js";
import {
  WorkflowProposalProjectionService,
} from "./projection-service.js";
import {
  WorkflowProposalCommandVerifier,
} from "./verification-executor.js";
import {
  WorkflowProposalVerificationService,
  type ProposalProcessAbsenceProbe,
} from "./verification-service.js";
import type {
  ProposalReceiverVerificationReview,
} from "./verification.js";
import {
  WorkflowProposalSettlementService,
} from "./settlement-service.js";
import {
  createWorkflowProposalLiveApply,
  type WorkflowProposalProjectContext,
} from "./project-service.js";
import type {
  ProposalCodingApplicationResult,
  ProposalCodingPhysicalBoundary,
  ProposalCodingProducerRuntime,
} from "./coding-lifecycle.js";
import type {
  VerificationProfileSnapshot,
} from "../verification/profiles.js";
import {
  WorkflowAuxiliaryProjectionInspector,
} from "./auxiliary-projection.js";

interface WriterRuntime {
  plan: ReturnType<typeof createProposalWriterLaunchPlan>;
  started: Awaited<
    ReturnType<WorkflowProposalWriterLaunchController["launch"]>
  >;
  writer: DurableWorkflowProposalWriter;
  writable: WorkflowProposalBtrfsObject;
  journal: WorkflowWriterRequestJournal;
}

interface ProjectionRuntime {
  final: WorkflowProposalBtrfsObject;
  publishedArtifacts: ProposalPublishedArtifacts;
}

/**
 * Selected physical composition. All privileged classes still require the
 * reviewed root-side boundary and retain productionAdmission=false.
 */
export class WorkflowProposalCodingPhysicalBoundary
implements ProposalCodingPhysicalBoundary {
  private readonly nativeRoot = nativeRuntimeRoot();
  private readonly helper = new BtrfsNativeHelper({
    helperPath: path.join(this.nativeRoot, "native", "workflow-btrfs-helper"),
  });
  private readonly command = new SandboxedCommandExecutor();
  private readonly systemd = new SystemdSystemWriterController();
  private writerRuntime?: WriterRuntime;
  private readonly projections = new Map<
    string,
    ProjectionRuntime
  >();
  private readonly verificationServices = new Map<
    string,
    WorkflowProposalVerificationService
  >();
  private treeSequestered = false;
  private treeParentWasStorageOwned = false;
  private proposalView?: Awaited<
    ReturnType<typeof createWorkflowProjectPrefixView>
  >;

  constructor(readonly options: {
    runDir: string;
    runDatabase: WorkflowRunDatabase;
    artifacts: WorkflowArtifactStore;
    resources: WorkflowStaticEffectResources;
    safety: SafetyConfiguration;
    project: WorkflowProposalProjectContext;
    now?: () => Date;
  }) {}

  async prepareMutation(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<void> {
    input.signal.throwIfAborted();
    assertPrivilegedProposalBoundary();
    if (this.treeSequestered) return;
    const target = this.options.project.storage.treesDir;
    const before = await fs.promises.lstat(target);
    if (
      !before.isDirectory()
      || before.isSymbolicLink()
      || (before.mode & 0o7777) !== 0o700
      || !(
        (before.uid === 1_000 && before.gid === 1_000)
        || (before.uid === 0 && before.gid === 0)
      )
    ) {
      throw new Error("Proposal tree parent cannot enter root custody");
    }
    if (before.uid === 1_000) {
      this.treeParentWasStorageOwned = true;
      await fs.promises.chown(target, 0, 0);
      const parent = await fs.promises.open(path.dirname(target), "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
    const after = await fs.promises.lstat(target);
    if (
      after.uid !== 0
      || after.gid !== 0
      || (after.mode & 0o7777) !== 0o700
    ) {
      throw new Error("Proposal tree parent root custody failed");
    }
    this.treeSequestered = true;
  }

  async prepareProducer(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingProducerRuntime> {
    if (
      this.writerRuntime
      && this.writerRuntime.writable.objectId === input.writable.objectId
    ) {
      return producerRuntime(
        this.writerRuntime,
        this.options.project,
      );
    }
    assertPrivilegedProposalBoundary();
    const writerManifest = await readManifest(
      path.join(this.nativeRoot, "native", "proposal-writer.json"),
    );
    const node = await reviewed("/usr/bin/node");
    const supervisor = await reviewed(path.join(
      this.nativeRoot,
      "src",
      "agents",
      "writer-supervisor-entry.js",
    ));
    const evidence = await privateDirectory(
      this.evidenceDirectory(input.state.reservation.transitionId),
    );
    const viewParent = path.join(
      "/run",
      `pi-workflow-writer-${
        input.state.reservation.transitionId.slice("transition_".length)
      }`,
    );
    const planPath = path.join(evidence, "writer-plan.json");
    const priorPlan = await exists(planPath)
      ? normalizeProposalWriterLaunchPlan(await readJson(planPath))
      : undefined;
    const plan = createProposalWriterLaunchPlan({
      reservation: input.state.reservation,
      writableReceipt: input.writable.receipt,
      objectParent: this.options.project.storage.treesDir,
      projectRelative: this.options.project.projectRelative,
      viewParent,
      launcher: {
        path: path.join(
          this.nativeRoot,
          "native",
          String(record(writerManifest.launcher).file),
        ),
        sha256: String(record(writerManifest.launcher).sha256),
      },
      node,
      supervisor,
      createdAt: priorPlan?.createdAt ?? this.timestamp(),
    });
    const launchPath = path.join(evidence, "writer-launch.json");
    await writeOrVerifyJson(planPath, plan);
    const controller = new WorkflowProposalWriterLaunchController(
      new WorkflowProposalWriterNativeClient(
        path.join(
          this.nativeRoot,
          "native",
          String(record(writerManifest.idmap).file),
        ),
      ),
      this.systemd,
    );
    let launch: Awaited<
      ReturnType<WorkflowProposalWriterLaunchController["launch"]>
    >;
    if (await exists(launchPath)) {
      try {
        launch = await controller.recover({
          plan,
          launchReceipt: await readJson(launchPath),
          controlDirectory: evidence,
          checkedAt: this.timestamp(),
          prepareViews: async views =>
            this.prepareAuxiliaryWriterViews(
              input.writable.objectId,
              views,
            ),
          signal: input.signal,
        });
      } catch (error) {
        await removeWriterViews(viewParent).catch(() => undefined);
        throw error;
      }
    } else {
      await prepareWriterViews(viewParent);
      try {
        launch = await controller.launch({
          plan,
          launcherReceiptPath: path.join(
            evidence,
            "writer-launcher.json",
          ),
          checkedAt: this.timestamp(),
          prepareViews: async views =>
            this.prepareAuxiliaryWriterViews(
              input.writable.objectId,
              views,
            ),
          signal: input.signal,
        });
      } catch (error) {
        await removeWriterViews(viewParent).catch(() => undefined);
        throw error;
      }
      await writeOrVerifyJson(launchPath, launch.launchReceipt);
    }
    const journal = new WorkflowWriterRequestJournal(
      path.join(evidence, "writer-journal"),
    );
    await journal.initialize();
    const relativeCwd = this.options.project.cwdRelative;
    const authority = {
      transitionId: input.state.reservation.transitionId,
      writableObjectId: input.writable.objectId,
      writableBindingHash: input.writable.binding.bindingHash,
      writableAuthorityHash: input.writable.authorityHash,
      providerViewRoot: plan.providerViewPath,
      providerViewCwd: path.join(
        plan.providerViewPath,
        relativeCwd === "." ? "" : relativeCwd,
      ),
      workspaceId: `workspace_${stableHash({
        transitionId: input.state.reservation.transitionId,
        writableObjectId: input.writable.objectId,
      }).slice(7, 39)}`,
      writerUnit: plan.unit,
      writerMainPid: Number(launch.launchReceipt.mainPid),
      writerControlGroup: launch.launchReceipt.controlGroup,
      launchHash: launch.launchReceipt.launchHash,
    };
    const writer = new DurableWorkflowProposalWriter(
      authority,
      journal,
      launch.nativeLaunch.transport,
      this.options.now,
    );
    this.writerRuntime = {
      plan,
      started: launch,
      writer,
      writable: input.writable,
      journal,
    };
    return producerRuntime(this.writerRuntime, this.options.project);
  }

  async capture(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }) {
    const runtime = this.writerRuntime;
    if (
      !runtime
      || runtime.writable.objectId !== input.writable.objectId
    ) {
      throw new Error("Proposal capture lacks the prepared exact writer");
    }
    const captureController = new WorkflowProposalWriterCaptureController(
      new WorkflowProposalWriterNativeClient(
        path.join(this.nativeRoot, "native", "workflow-idmap-mount"),
      ),
      this.systemd,
      this.options.project.storage.objects,
    );
    const receipt = await runtime.writer.handoff({
      capture: async ({ handoff }) => await captureController.capture({
        plan: runtime.plan,
        launch: runtime.started.launchReceipt,
        handoff,
        writable: input.writable,
        proposalBinding: input.state.reservation.proposalObject,
        proposalCreatedAt: this.timestamp(),
        capturedAt: this.timestamp(),
        signal: input.signal,
      }),
    }, input.signal);
    await writeOrVerifyJson(
      path.join(
        this.evidenceDirectory(input.state.reservation.transitionId),
        "writer-capture.json",
      ),
      receipt,
    );
    await removeProposalWriterControlPipes(
      this.evidenceDirectory(input.state.reservation.transitionId),
      input.state.reservation.transitionId,
    );
    await removeWriterViews(runtime.plan.viewParent);
    const inspection = await this.options.project.storage.objects
      .validateObject({
        binding: input.state.reservation.proposalObject,
        receipt: receipt.proposalReceipt,
      }, input.signal);
    const objects = this.options.project.storage.objects;
    if (
      objects instanceof WorkflowCompositeProposalObjectStore
      && objects.auxiliaryRoots.length
    ) {
      this.proposalView ??= await createWorkflowProjectPrefixView({
        runId: this.options.runDatabase.readRun().runId,
        viewSuffix: `proposal-${
          input.state.reservation.transitionId.slice(
            "transition_".length,
            "transition_".length + 16,
          )
        }`,
        objectParent: this.options.project.storage.treesDir,
        objectId: input.state.reservation.proposalObject.objectId,
        projectRelative: this.options.project.projectRelative,
        cwdRelative: ".",
        inspection,
        helperPath: path.join(
          this.nativeRoot,
          "native",
          "workflow-idmap-mount",
        ),
        auxiliaryRoots: objects.auxiliaryRoots.map(root => {
          const proposal = objects.auxiliaryObject(
            root,
            input.state.reservation.proposalObject.objectId,
          );
          if (!proposal || proposal.role !== "P") {
            throw new Error(
              `Auxiliary root ${root.semanticPath} lacks exact P`,
            );
          }
          return {
            semanticPath: root.semanticPath,
            objectParent: root.objects.treesDir,
            objectId: proposal.objectId,
            projectRelative: root.projectRelative,
            inspection: proposal.inspection,
          };
        }),
        signal: input.signal,
      });
    }
    return {
      proposal: objectFromPhysical(
        this.options.project,
        input.state.reservation.proposalObject,
        receipt.proposalReceipt,
        inspection,
        receipt.snapshotIoctlErrno,
      ),
      ...(this.proposalView
        ? { semanticRoot: this.proposalView.root }
        : {}),
    };
  }

  async inventory(input: {
    state: ProposalTransitionState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }) {
    assertPrivilegedProposalBoundary();
    const manifest = await readManifest(
      path.join(this.nativeRoot, "native", "proposal-inventory.json"),
    );
    const directory = await storageDirectory(path.join(
      this.options.project.evidenceRoot,
      "inventory-evidence",
      input.state.reservation.transitionId,
    ));
    const collected = [await this.collectInventoryRoot({
      state: input.state,
      source: {
        objectId: input.state.reservation.source.objectId,
        path: this.options.project.accepted.physicalPath,
        authority: physicalAuthority(
          this.options.project.accepted.authority,
          true,
        ),
        receiptHash: input.state.reservation.source.receiptHash,
      },
      proposal: input.proposal,
      projectRelative: this.options.project.projectRelative,
      semanticPrefix: ".",
      directory,
      manifest,
      signal: input.signal,
    })];
    const objects = this.options.project.storage.objects;
    if (objects instanceof WorkflowCompositeProposalObjectStore) {
      for (const root of objects.auxiliaryRoots) {
        const proposal = objects.auxiliaryObject(
          root,
          input.proposal.objectId,
        );
        if (!proposal || proposal.role !== "P" || !proposal.readOnly) {
          throw new Error(
            `Auxiliary root ${root.semanticPath} lacks immutable P`,
          );
        }
        collected.push(await this.collectInventoryRoot({
          state: input.state,
          source: {
            objectId: root.source.objectId,
            path: root.source.path,
            authority: physicalAuthority(root.source.authority, true),
            receiptHash: root.source.receiptHash,
          },
          proposal,
          projectRelative: root.projectRelative,
          semanticPrefix: root.semanticPath,
          directory,
          manifest,
          signal: input.signal,
        }));
      }
    }
    return mergeRootInventories(
      input.state.reservation.transitionId,
      input.state.reservation.source.objectId,
      input.proposal.objectId,
      collected,
      this.timestamp(),
    );
  }

  async proposalRoot(input: {
    state: ProposalTransitionState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<string> {
    const objects = this.options.project.storage.objects;
    if (
      !(objects instanceof WorkflowCompositeProposalObjectStore)
      || !objects.auxiliaryRoots.length
    ) {
      return semanticObjectPath(
        input.proposal.path,
        this.options.project.projectRelative,
      );
    }
    this.proposalView ??= await createWorkflowProjectPrefixView({
      runId: this.options.runDatabase.readRun().runId,
      viewSuffix: `proposal-${
        input.state.reservation.transitionId.slice(
          "transition_".length,
          "transition_".length + 16,
        )
      }`,
      objectParent: this.options.project.storage.treesDir,
      objectId: input.proposal.objectId,
      projectRelative: this.options.project.projectRelative,
      cwdRelative: ".",
      inspection: input.proposal.inspection,
      helperPath: path.join(
        this.nativeRoot,
        "native",
        "workflow-idmap-mount",
      ),
      auxiliaryRoots: objects.auxiliaryRoots.map(root => {
        const proposal = objects.auxiliaryObject(
          root,
          input.proposal.objectId,
        );
        if (!proposal || proposal.role !== "P") {
          throw new Error(
            `Auxiliary root ${root.semanticPath} lacks exact P`,
          );
        }
        return {
          semanticPath: root.semanticPath,
          objectParent: root.objects.treesDir,
          objectId: proposal.objectId,
          projectRelative: root.projectRelative,
          inspection: proposal.inspection,
        };
      }),
      signal: input.signal,
    });
    return this.proposalView.root;
  }

  private async collectInventoryRoot(input: {
    state: ProposalTransitionState;
    source: {
      objectId: string;
      path: string;
      authority: ReturnType<typeof btrfsPhysicalAuthority>;
      receiptHash: string;
    };
    proposal: WorkflowProposalBtrfsObject;
    projectRelative: string;
    semanticPrefix: string;
    directory: string;
    manifest: Record<string, unknown>;
    signal: AbortSignal;
  }) {
    const request = createBtrfsNoDataSendRequest({
      transitionId: input.state.reservation.transitionId,
      sourceObjectId: input.source.objectId,
      proposalObjectId: input.proposal.objectId,
      sourceAuthority: input.source.authority,
      proposalAuthority: btrfsPhysicalAuthority(
        input.proposal.inspection,
      ),
      sourceReceiptHash: input.source.receiptHash,
      proposalReceiptHash: input.proposal.receiptHash,
      projectRelative: input.projectRelative,
    });
    const token = request.requestHash.slice(7);
    const native = await new WorkflowProposalInventoryNativeClient({
      runner: binaryFromManifest(
        this.nativeRoot,
        record(input.manifest.runner),
      ),
      collector:
        binaryFromManifest(
          this.nativeRoot,
          record(input.manifest.collector),
        ),
      broker: binaryFromManifest(
        this.nativeRoot,
        record(input.manifest.broker),
      ),
    }, this.systemd).collect({
      request,
      sourcePath: input.source.path,
      proposalPath: input.proposal.path,
      streamPath: path.join(input.directory, `stream-${token}.bin`),
      nativeReceiptPath: path.join(
        input.directory,
        `native-receipt-${token}.json`,
      ),
      boundaryEvidencePath: path.join(
        input.directory,
        `collector-boundary-${token}.json`,
      ),
      collectorReceiptPath: path.join(
        input.directory,
        `collector-receipt-${token}.json`,
      ),
      collectedAt: this.timestamp(),
      signal: input.signal,
    });
    const views = await createInventoryReadViews({
      helperPath: path.join(
        this.nativeRoot,
        "native",
        "workflow-idmap-mount",
      ),
      objectParent: path.dirname(input.source.path),
      source: {
        objectId: input.source.objectId,
        path: input.source.path,
      },
      proposal: {
        objectId: input.proposal.objectId,
        path: input.proposal.path,
      },
      token,
      helper: this.helper,
      signal: input.signal,
    });
    let parsed: Awaited<
      ReturnType<WorkflowProposalInventoryParserClient["run"]>
    >;
    try {
      const parser = record(input.manifest.parser);
      parsed = await new WorkflowProposalInventoryParserClient({
        node: await reviewed("/usr/bin/node"),
        entry: binaryFromManifest(this.nativeRoot, {
          file: String(parser.entry),
          sha256: parser.entrySha256,
        }),
        stateReader: binaryFromManifest(
          this.nativeRoot,
          {
            file: String(parser.stateReader),
            sha256: parser.stateReaderSha256,
          },
        ),
        setpriv: {
          path: String(parser.setpriv),
          sha256: String(parser.setprivSha256),
        },
      }).run({
        request,
        collectorReceipt: native.collectorReceipt,
        sourcePath: views.source,
        proposalPath: views.proposal,
        streamPath: native.streamPath,
        evidenceDirectory: input.directory,
        manifestPath: path.join(
          input.directory,
          `parser-manifest-${token}.json`,
        ),
        absenceReceiptPath: path.join(
          input.directory,
          `parser-absence-${token}.json`,
        ),
        completedAt: this.timestamp(),
        signal: input.signal,
      });
    } finally {
      await views.close();
    }
    const [inventory, protectedSet] = await Promise.all([
      readJson(path.join(
        input.directory,
        `observed-inventory-${token}.json`,
      ))
        .then(normalizeProposalObservedInventory),
      readJson(path.join(
        input.directory,
        `protected-set-${token}.json`,
      ))
        .then(normalizeProposalProtectedSet),
    ]);
    if (
      inventory.inventoryHash !== parsed.completion.inventoryHash
      || protectedSet.protectedSetHash
        !== parsed.completion.protectedSetHash
    ) {
      throw new Error("Proposal parser output changed inventory authority");
    }
    return {
      semanticPrefix: input.semanticPrefix,
      inventory,
      protectedSet,
    };
  }

  async projectAndVerify(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<{ review: ProposalReceiverVerificationReview }> {
    let state = this.state(input.state.reservation.transitionId);
    const selection = state.selections.at(-1);
    if (!selection) throw new Error("Projection lacks current selection");
    let projection = this.projections.get(selection.selectionId);
    if (!projection) {
      projection = await this.restoreProjection(state, selection.selectionId);
    }
    if (!projection) {
      const proposalReceipt = state.objectReceipts.find(entry =>
        entry.objectId === state.reservation.proposalObject.objectId);
      if (!proposalReceipt) throw new Error("Projection lost immutable P");
      const projectionManifest = await readManifest(
        path.join(
          this.nativeRoot,
          "native",
          "proposal-projection.json",
        ),
      );
      const publisherViewParent = path.join(
        "/run",
        `pi-workflow-publisher-${
          state.reservation.transitionId.slice("transition_".length)
        }`,
      );
      const publisher = new WorkflowProposalPublisherNativeClient({
        binaries: {
          runner: binaryFromManifest(
            this.nativeRoot,
            record(projectionManifest.runner),
          ),
          publisher: binaryFromManifest(
            this.nativeRoot,
            record(projectionManifest.publisher),
          ),
          idmap: binaryFromManifest(this.nativeRoot, {
            file: String(record(projectionManifest.views).helper),
            sha256: record(projectionManifest.views).helperSha256,
          }),
        },
        viewParent: publisherViewParent,
        systemd: this.systemd,
      });
      const compositeObjects =
        this.options.project.storage.objects
          instanceof WorkflowCompositeProposalObjectStore
          ? this.options.project.storage.objects
          : undefined;
      const routedPublisher: ProposalPublisher = compositeObjects
        ? new WorkflowAuxiliaryProposalPublisher(
            publisher,
            compositeObjects,
          )
        : publisher;
      const proposalAuxiliaryView = compositeObjects?.auxiliaryRoots.length
        ? await createWorkflowProjectPrefixView({
            runId: this.options.runDatabase.readRun().runId,
            viewSuffix: `proposal-${selection.selectionId.slice(
              "selection_".length,
              "selection_".length + 16,
            )}`,
            objectParent: this.options.project.storage.treesDir,
            objectId: state.reservation.proposalObject.objectId,
            projectRelative: this.options.project.projectRelative,
            cwdRelative: ".",
            inspection: await this.helper.inspect(
              this.options.project.storage.objects.objectPath(
                state.reservation.proposalObject.objectId,
              ),
              input.signal,
            ),
            helperPath: path.join(
              this.nativeRoot,
              "native",
              "workflow-idmap-mount",
            ),
            auxiliaryRoots: compositeObjects.auxiliaryRoots.map(root => {
              const proposal = compositeObjects.auxiliaryObject(
                root,
                state.reservation.proposalObject.objectId,
              );
              if (!proposal || proposal.role !== "P") {
                throw new Error(
                  `Auxiliary root ${root.semanticPath} lacks exact P`,
                );
              }
              return {
                semanticPath: root.semanticPath,
                objectParent: root.objects.treesDir,
                objectId: proposal.objectId,
                projectRelative: root.projectRelative,
                inspection: proposal.inspection,
              };
            }),
            signal: input.signal,
          })
        : undefined;
      const projectionDirectory = await storageDirectory(path.join(
        this.options.project.evidenceRoot,
        "projection-evidence",
        state.reservation.transitionId,
      ));
      let created: Awaited<
        ReturnType<WorkflowProposalProjectionService["project"]>
      >;
      try {
        created = await new WorkflowProposalProjectionService(
          this.options.project.database,
          this.options.project.storage.objects,
          routedPublisher,
          compositeObjects
            ? new WorkflowAuxiliaryProjectionInspector(
                new BtrfsProposalProjectionInspector(this.helper),
                compositeObjects,
              )
            : new BtrfsProposalProjectionInspector(this.helper),
          this.options.artifacts,
          this.options.now,
        ).project({
          transitionId: state.reservation.transitionId,
          source: {
            ...this.options.project.accepted,
            path: this.options.project.accepted.physicalPath,
          },
          projectRelative: this.options.project.projectRelative,
          proposal: {
            binding: state.reservation.proposalObject,
            receipt: proposalReceipt,
            path: this.options.project.storage.objects.objectPath(
              state.reservation.proposalObject.objectId,
            ),
          },
          ...(proposalAuxiliaryView
            ? { artifactProposalRoot: proposalAuxiliaryView.root }
            : {}),
          evidenceDirectory: projectionDirectory,
          publicationAttemptId: `publication_${stableHash({
            transitionId: state.reservation.transitionId,
            selectionId: selection.selectionId,
          }).slice(7, 39)}`,
          signal: input.signal,
        });
      } finally {
        await proposalAuxiliaryView?.close().catch(() => undefined);
        await removePublisherViews(publisherViewParent)
          .catch(() => undefined);
      }
      projection = {
        final: created.final,
        publishedArtifacts: created.publishedArtifacts,
      };
      this.projections.set(selection.selectionId, projection);
    }
    state = this.state(state.reservation.transitionId);
    const profile = this.verificationProfile();
    const verificationDirectory = await privateDirectory(path.join(
      this.evidenceDirectory(state.reservation.transitionId),
      "verification",
    ));
    const service = new WorkflowProposalVerificationService(
      this.options.project.database,
      this.options.project.storage.objects,
      new WorkflowProposalCommandVerifier(
        this.options.runDir,
        this.command,
        this.options.safety,
        this.options.now,
      ),
      composedAbsence(this.options.now),
      this.options.now,
      this.options.project.projectRelative,
    );
    this.verificationServices.set(selection.selectionId, service);
    const composite = this.options.project.storage.objects
      instanceof WorkflowCompositeProposalObjectStore
      ? this.options.project.storage.objects
      : undefined;
    const finalView = composite?.auxiliaryRoots.length
      ? await createWorkflowProjectPrefixView({
          runId: this.options.runDatabase.readRun().runId,
          viewSuffix: `final-${selection.selectionId.slice(
            "selection_".length,
            "selection_".length + 16,
          )}`,
          parentPath: path.join(
            verificationDirectory,
            "workspace-view",
          ),
          objectParent: path.dirname(projection.final.path),
          objectId: projection.final.objectId,
          projectRelative: this.options.project.projectRelative,
          cwdRelative: ".",
          inspection: projection.final.inspection,
          helperPath: path.join(
            this.nativeRoot,
            "native",
            "workflow-idmap-mount",
          ),
          auxiliaryRoots: composite.auxiliaryRoots.map(root => {
            const final = composite.auxiliaryObject(
              root,
              projection!.final.objectId,
            );
            if (!final || final.role !== "F" || !final.readOnly) {
              throw new Error(
                `Auxiliary root ${root.semanticPath} lacks exact F`,
              );
            }
            return {
              semanticPath: root.semanticPath,
              objectParent: path.dirname(final.path),
              objectId: final.objectId,
              projectRelative: root.projectRelative,
              inspection: final.inspection,
            };
          }),
          signal: input.signal,
        })
      : undefined;
    try {
      const result = await service.verify({
        transitionId: state.reservation.transitionId,
        final: {
          binding: projection.final.binding,
          receipt: projection.final.receipt,
          path: semanticObjectPath(
            projection.final.path,
            this.options.project.projectRelative,
          ),
          ...(finalView ? { workspacePath: finalView.root } : {}),
        },
        profile,
        evidenceDirectory: verificationDirectory,
        signal: input.signal,
      });
      return { review: result.review };
    } finally {
      await finalView?.close();
    }
  }

  async recordDisposition(input: {
    state: ProposalTransitionState;
    review: ProposalReceiverVerificationReview;
    toolCallId: string;
    disposition: "acknowledge" | "reject" | "revise";
    summary: string;
    signal: AbortSignal;
  }): Promise<ProposalTransitionState> {
    input.signal.throwIfAborted();
    const service = this.verificationServices.get(input.review.selectionId);
    if (!service) {
      throw new Error("Receiver disposition lacks verification service");
    }
    return service.recordReceiverDisposition({
      transitionId: input.state.reservation.transitionId,
      receiverSessionId: input.review.receiverSessionId,
      toolCallId: input.toolCallId,
      expectedReviewHash: input.review.reviewHash,
      disposition: input.disposition,
      summary: input.summary,
    }).state;
  }

  async settleAndApply(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<ProposalCodingApplicationResult> {
    const selection = input.state.selections.at(-1);
    if (!selection) throw new Error("Settlement lacks selection");
    const projection = this.projections.get(selection.selectionId)
      ?? await this.restoreProjection(
        input.state,
        selection.selectionId,
      );
    if (!projection) {
      throw new Error("Settlement restart lost projection result");
    }
    await this.retireMutableObjects(input.state, input.signal);
    await new WorkflowProposalSettlementService(
      this.options.project.database,
      new WorkflowProposalBtrfsPhysicalObserver(
        this.options.project.storageRoot,
        this.helper,
        this.options.now,
      ),
      this.options.now,
    ).settle({
      transitionId: input.state.reservation.transitionId,
      publishedArtifacts: projection.publishedArtifacts,
      signal: input.signal,
    });
    const application = await createWorkflowProposalLiveApply(
      this.options.project,
      input.state.reservation.transitionId,
      this.options.now,
    ).apply(input.state.reservation.transitionId, input.signal);
    if (
      application.status !== "applied"
      && application.status !== "conflicted"
    ) {
      throw new Error("Settled proposal live application remains pending");
    }
    await this.releaseTreeParent();
    await this.close();
    return {
      status: application.status,
      changedPaths: application.changedPaths,
      receiptHash: application.receiptHash!,
      conflicts: application.conflicts,
    };
  }

  async close(): Promise<void> {
    const view = this.proposalView;
    this.proposalView = undefined;
    await view?.close();
  }

  writer(): DurableWorkflowProposalWriter | undefined {
    return this.writerRuntime?.writer;
  }

  writerPlan() {
    return this.writerRuntime?.plan;
  }

  private verificationProfile(): VerificationProfileSnapshot {
    const binding = this.options.resources.verifications["builtin:coding"];
    const profile = binding?.authority.profile as unknown as
      | VerificationProfileSnapshot
      | undefined;
    if (!binding || binding.selector !== "builtin:coding" || !profile) {
      throw new Error("Proposal coding lacks pinned verification profile");
    }
    return profile;
  }

  private async restoreProjection(
    state: ProposalTransitionState,
    selectionId: string,
  ): Promise<ProjectionRuntime | undefined> {
    const selectionObjects = state.selectionObjects.find(entry =>
      entry.selectionId === selectionId);
    const inspection = state.finalInspections.find(entry =>
      entry.selectionId === selectionId && entry.outcome === "passed");
    const finalReceipt = selectionObjects
      ? state.objectReceipts.find(entry =>
          entry.objectId === selectionObjects.finalObject.objectId)
      : undefined;
    const manifest = state.publicationManifests.find(entry =>
      entry.selectionId === selectionId);
    if (
      !selectionObjects
      || !inspection
      || !finalReceipt
      || !manifest
    ) {
      return undefined;
    }
    const physical = await this.options.project.storage.objects
      .validateObject({
        binding: selectionObjects.finalObject,
        receipt: finalReceipt,
      });
    const publicationAttemptId = `publication_${stableHash({
      transitionId: state.reservation.transitionId,
      selectionId,
    }).slice(7, 39)}`;
    const publishedArtifacts = await readJson(path.join(
      this.options.project.evidenceRoot,
      "projection-evidence",
      state.reservation.transitionId,
      publicationAttemptId,
      "artifacts.json",
    )) as ProposalPublishedArtifacts;
    if (
      publishedArtifacts.transitionId
        !== state.reservation.transitionId
      || publishedArtifacts.selectionId !== selectionId
      || publishedArtifacts.proposalObjectId
        !== state.reservation.proposalObject.objectId
      || publishedArtifacts.publicationHash !== stableHash({
        format: "pi-workflow-proposal-published-artifacts-hash",
        value: {
          format: publishedArtifacts.format,
          formatVersion: publishedArtifacts.formatVersion,
          transitionId: publishedArtifacts.transitionId,
          selectionId: publishedArtifacts.selectionId,
          proposalObjectId: publishedArtifacts.proposalObjectId,
          entries: publishedArtifacts.entries,
          publishedAt: publishedArtifacts.publishedAt,
        },
      })
    ) {
      throw new Error("Restored proposal artifacts changed authority");
    }
    const result = {
      final: objectFromPhysical(
        this.options.project,
        selectionObjects.finalObject,
        finalReceipt,
        physical,
        17,
      ),
      publishedArtifacts,
    };
    this.projections.set(selectionId, result);
    return result;
  }

  private state(transitionId: string): ProposalTransitionState {
    const state = this.options.project.database.readProposalTransition(
      transitionId,
    );
    if (!state) throw new Error("Proposal transition disappeared");
    return state;
  }

  private evidenceDirectory(transitionId: string): string {
    return path.join(
      this.options.project.evidenceRoot,
      "evidence",
      transitionId,
    );
  }

  private timestamp(): string {
    return (this.options.now ?? (() => new Date()))().toISOString();
  }

  private async prepareAuxiliaryWriterViews(
    writableObjectId: string,
    views: {
      plan: ReturnType<typeof createProposalWriterLaunchPlan>;
      writerMount: { viewMountId: string };
      providerMount: { viewMountId: string };
      inspect: boolean;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const objects = this.options.project.storage.objects;
    if (!(objects instanceof WorkflowCompositeProposalObjectStore)) return;
    for (const root of objects.auxiliaryRoots) {
      const writable = objects.auxiliaryObject(root, writableObjectId);
      if (!writable || writable.role !== "W" || writable.readOnly) {
        throw new Error(
          `Auxiliary root ${root.semanticPath} lacks exact W authority`,
        );
      }
      const source = {
        semanticPath: root.semanticPath,
        objectParent: root.objects.treesDir,
        objectId: writable.objectId,
        projectRelative: root.projectRelative,
        inspection: writable.inspection,
      };
      await graftWorkflowProjectView({
        helperPath: path.join(
          this.nativeRoot,
          "native",
          "workflow-idmap-mount",
        ),
        role: "writer",
        targetRoot: views.plan.writerViewPath,
        targetMountId: views.writerMount.viewMountId,
        source,
        inspect: views.inspect,
        ...(views.signal ? { signal: views.signal } : {}),
      });
      await graftWorkflowProjectView({
        helperPath: path.join(
          this.nativeRoot,
          "native",
          "workflow-idmap-mount",
        ),
        role: "provider",
        targetRoot: views.plan.providerViewPath,
        targetMountId: views.providerMount.viewMountId,
        source,
        inspect: views.inspect,
        ...(views.signal ? { signal: views.signal } : {}),
      });
    }
  }

  private async releaseTreeParent(): Promise<void> {
    if (!this.treeSequestered) return;
    if (!this.treeParentWasStorageOwned) {
      this.treeSequestered = false;
      return;
    }
    const target = this.options.project.storage.treesDir;
    const before = await fs.promises.lstat(target);
    if (
      !before.isDirectory()
      || before.isSymbolicLink()
      || before.uid !== 0
      || before.gid !== 0
      || (before.mode & 0o7777) !== 0o700
    ) {
      throw new Error("Proposal tree parent left root custody");
    }
    await fs.promises.chown(target, 1_000, 1_000);
    const parent = await fs.promises.open(path.dirname(target), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    this.treeSequestered = false;
    this.treeParentWasStorageOwned = false;
  }

  private async retireMutableObjects(
    state: ProposalTransitionState,
    signal: AbortSignal,
  ): Promise<void> {
    const manifest = await readManifest(path.join(
      this.nativeRoot,
      "native",
      "proposal-native-brokers.json",
    ));
    const deletion = (manifest.brokers as unknown[]).map(record)
      .find(entry => entry.operation === "delete-subvolume");
    if (!deletion) {
      throw new Error("Proposal retirement broker is unavailable");
    }
    const broker = path.join(
      this.nativeRoot,
      "native",
      String(deletion.file),
    );
    await assertReviewedRootBinary(broker, String(deletion.sha256));
    const selection = state.selectionObjects.at(-1);
    const objectIds = [
      selection?.candidateObject.objectId,
      state.reservation.writableObject.objectId,
    ].filter((value): value is string => Boolean(value));
    for (const objectId of objectIds) {
      const objects = this.options.project.storage.objects;
      const locations = [{
        parent: this.options.project.storage.treesDir,
        target: objects.objectPath(objectId),
      }];
      if (objects instanceof WorkflowCompositeProposalObjectStore) {
        for (const root of objects.auxiliaryRoots) {
          const auxiliary = objects.auxiliaryObject(root, objectId);
          if (auxiliary) {
            locations.push({
              parent: root.objects.treesDir,
              target: auxiliary.path,
            });
          }
        }
      }
      for (const location of locations) {
        signal.throwIfAborted();
        try {
          await fs.promises.lstat(location.target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const inspection = await this.helper.inspect(
          location.target,
          signal,
        );
        if (inspection.readOnly) {
          throw new Error(
            "Mutable proposal retirement found immutable state",
          );
        }
        await runRetirementBroker({
          broker,
          parent: location.parent,
          objectId,
          inspection,
          signal,
        });
      }
    }
  }
}

class WorkflowAuxiliaryProposalPublisher implements ProposalPublisher {
  constructor(
    private readonly delegate: ProposalPublisher,
    private readonly objects: WorkflowCompositeProposalObjectStore,
  ) {}

  async publish(
    input: Parameters<ProposalPublisher["publish"]>[0],
  ) {
    const auxiliaryRoots = this.objects.auxiliaryRoots.map(root => {
      const proposal = this.objects.auxiliaryObject(
        root,
        input.proposal.binding.objectId,
      );
      const candidate = this.objects.auxiliaryObject(
        root,
        input.candidate.objectId,
      );
      if (
        !proposal
        || proposal.role !== "P"
        || !proposal.readOnly
        || !candidate
        || candidate.role !== "C"
        || candidate.readOnly
      ) {
        throw new Error(
          `Auxiliary root ${root.semanticPath} lacks exact P/C authority`,
        );
      }
      return {
        semanticPath: root.semanticPath,
        projectRelative: root.projectRelative,
        proposal,
        candidate,
      };
    });
    return await this.delegate.publish({
      ...input,
      auxiliaryRoots,
    });
  }
}

function producerRuntime(
  runtime: WriterRuntime,
  project: WorkflowProposalProjectContext,
): ProposalCodingProducerRuntime {
  const lineage = project.database.readAcceptedLineage(project.projectId);
  if (!lineage) throw new Error("Producer runtime lost accepted lineage");
  const workspace: Extract<AgentWorkspaceHandle, { mode: "proposal" }> = {
    mode: "proposal",
    root: runtime.writer.authority.providerViewRoot,
    cwd: runtime.writer.authority.providerViewCwd,
    authorityHash: runtime.writer.authority.writableAuthorityHash,
    workspace: {
      kind: "proposal",
      workspaceId: runtime.writer.authority.workspaceId,
      objectId: runtime.writer.authority.writableObjectId,
      authorityHash: runtime.writer.authority.writableAuthorityHash,
      mutationHead: runtime.writer.authority.writableBindingHash,
      lineageHash: lineage.lineageHash,
      writeScopeHash: stableHash({
        format: "pi-workflow-proposal-write-scope",
        transitionId: runtime.writer.authority.transitionId,
        scope: "complete-W",
      }),
    },
  };
  return { workspace, writer: runtime.writer };
}

function mergeRootInventories(
  transitionId: string,
  sourceObjectId: string,
  proposalObjectId: string,
  roots: Array<{
    semanticPrefix: string;
    inventory: ProposalObservedInventory;
    protectedSet: ProposalProtectedSet;
  }>,
  createdAt: string,
): {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
} {
  const entries = roots.flatMap(root =>
    root.inventory.entries.map(entry => ({
      path: prefixedAuxiliaryPath(root.semanticPrefix, entry.path),
      before: entry.before,
      after: entry.after,
      dependencyPaths: entry.dependencyPaths.map(dependency =>
        prefixedAuxiliaryPath(root.semanticPrefix, dependency)),
    })));
  const inventory = createProposalObservedInventory({
    transitionId,
    sourceObjectId,
    proposalObjectId,
    collectorReceiptHash: stableHash({
      format: "pi-workflow-composite-collector-receipts",
      values: roots.map(root => root.inventory.collectorReceiptHash),
    }),
    parserReceiptHash: stableHash({
      format: "pi-workflow-composite-parser-receipts",
      values: roots.map(root => root.inventory.parserReceiptHash),
    }),
    comparisonReceiptHash: stableHash({
      format: "pi-workflow-composite-comparison-receipts",
      values: roots.map(root => root.inventory.comparisonReceiptHash),
    }),
    entries,
    createdAt,
  });
  const mergedByPath = new Map(
    inventory.entries.map(entry => [entry.path, entry]),
  );
  const protectedEntries = roots.flatMap(root =>
    root.protectedSet.entries.map(entry => {
      const merged = mergedByPath.get(
        prefixedAuxiliaryPath(root.semanticPrefix, entry.path),
      );
      if (!merged) {
        throw new Error("Composite protected change lost inventory entry");
      }
      return {
        changeId: merged.changeId,
        reasons: entry.reasons,
      };
    }));
  return {
    inventory,
    protectedSet: createProposalProtectedSet({
      inventory,
      entries: protectedEntries,
      createdAt,
    }),
  };
}

function prefixedAuxiliaryPath(prefix: string, semanticPath: string): string {
  return prefix === "."
    ? semanticPath
    : semanticPath === "."
      ? prefix
      : path.posix.join(prefix, semanticPath);
}

function objectFromPhysical(
  project: WorkflowProposalProjectContext,
  binding: ProposalTransitionState["reservation"]["proposalObject"],
  receipt: ProposalTransitionState["objectReceipts"][number],
  inspection: WorkflowProposalBtrfsObject["inspection"],
  snapshotIoctlErrno: number,
): WorkflowProposalBtrfsObject {
  return {
    objectId: binding.objectId,
    role: binding.role as "W" | "P" | "C" | "F",
    authority: receipt.authority,
    authorityHash: receipt.authorityHash,
    receiptHash: receipt.receiptHash,
    readOnly: receipt.readOnly,
    binding,
    receipt,
    inspection,
    snapshotIoctlErrno,
    path: project.storage.objects.objectPath(binding.objectId),
  };
}

function physicalAuthority(
  authority: WorkflowProposalProjectContext["accepted"]["authority"],
  readOnly: boolean,
) {
  return {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: authority.filesystemUuid,
    metadataUuid: authority.metadataUuid,
    subvolumeUuid: authority.subvolumeUuid,
    parentUuid: authority.parentUuid,
    receivedUuid: authority.receivedUuid,
    readOnly,
  };
}

function semanticObjectPath(root: string, relative: string): string {
  return relative === "."
    ? root
    : path.join(root, ...relative.split("/"));
}

function composedAbsence(
  now: (() => Date) | undefined,
): ProposalProcessAbsenceProbe {
  return {
    inspect: async ({ state, verification }) => {
      const checkedAt = (now ?? (() => new Date()))().toISOString();
      const writerPopulation = await inspectUidProcessPopulation({
        uid: 2_000,
        checkedAt,
      });
      if (
        !writerPopulation.complete
        || writerPopulation.processes.length !== 0
        || writerPopulation.outsidePids.length !== 0
      ) {
        throw new Error(
          "Proposal process-absence scan found residual writer authority",
        );
      }
      const entries = PROPOSAL_PROCESS_ROLES.map(role => ({
        role,
        units: [] as string[],
        residentPids: [] as number[],
        absent: true,
      }));
      return {
        entries,
        evidenceArtifactHash: stableHash({
          format: "pi-workflow-composed-process-absence",
          transitionId: state.reservation.transitionId,
          verificationResultHash: verification.resultHash,
          writerPopulationHash: writerPopulation.evidenceHash,
          publicationReceiptHashes: state.publicationReceipts.map(
            receipt => receipt.receiptHash,
          ),
          finalInspectionHashes: state.finalInspections.map(
            inspection => inspection.inspectionHash,
          ),
          entries,
          checkedAt,
        }),
        checkedAt,
      };
    },
  };
}

function binaryFromManifest(
  root: string,
  value: Record<string, unknown>,
): ReviewedProposalInventoryBinary {
  const file = String(value.file);
  return {
    path: path.resolve(path.join(root, "native", file)),
    sha256: String(value.sha256),
  };
}

async function reviewed(target: string): Promise<{
  path: string;
  sha256: string;
}> {
  return { path: target, sha256: sha256(await fs.promises.readFile(target)) };
}

async function readManifest(target: string): Promise<Record<string, unknown>> {
  return record(await readJson(target));
}

async function readJson(target: string): Promise<unknown> {
  const stat = await fs.promises.lstat(target);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) {
    throw new Error(`Unsafe proposal evidence ${target}`);
  }
  return JSON.parse(await fs.promises.readFile(target, "utf8"));
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Proposal native manifest is invalid");
  }
  return value as Record<string, unknown>;
}

async function privateDirectory(target: string): Promise<string> {
  await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
  const [stat, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !stat.isDirectory()
    || stat.isSymbolicLink()
    || real !== path.resolve(target)
    || (stat.mode & 0o777) !== 0o700
  ) {
    throw new Error(`Unsafe proposal evidence directory ${target}`);
  }
  return real;
}

async function storageDirectory(target: string): Promise<string> {
  await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
  for (
    let current = target;
    current.startsWith(`${path.dirname(path.dirname(target))}${path.sep}`);
    current = path.dirname(current)
  ) {
    await fs.promises.chown(current, 1_000, 1_000);
    await fs.promises.chmod(current, 0o700);
    if (current === path.dirname(target)) break;
  }
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 1_000
    || status.gid !== 1_000
    || (status.mode & 0o7777) !== 0o700
    || real !== path.resolve(target)
  ) {
    throw new Error(`Unsafe proposal storage evidence directory ${target}`);
  }
  return real;
}

async function prepareWriterViews(target: string): Promise<void> {
  await fs.promises.mkdir(target, { mode: 0o711 });
  await fs.promises.chmod(target, 0o711);
  const status = await fs.promises.lstat(target);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== 0o711
    || await fs.promises.realpath(target) !== path.resolve(target)
  ) {
    throw new Error(`Unsafe proposal writer view parent ${target}`);
  }
  for (const name of ["writer", "provider"]) {
    const child = path.join(target, name);
    await fs.promises.mkdir(child, { mode: 0o700 });
    const childStatus = await fs.promises.lstat(child);
    if (
      !childStatus.isDirectory()
      || childStatus.isSymbolicLink()
      || childStatus.uid !== 0
      || childStatus.gid !== 0
      || (childStatus.mode & 0o7777) !== 0o700
      || await fs.promises.realpath(child) !== child
    ) {
      throw new Error(`Unsafe proposal writer mount point ${child}`);
    }
  }
}

async function removeWriterViews(target: string): Promise<void> {
  for (const name of ["provider", "writer"]) {
    await fs.promises.rmdir(path.join(target, name));
  }
  await fs.promises.rmdir(target);
}

async function removePublisherViews(target: string): Promise<void> {
  for (const name of ["candidate", "proposal"]) {
    await fs.promises.rmdir(path.join(target, name));
  }
  await fs.promises.rmdir(target);
}

async function createInventoryReadViews(input: {
  helperPath: string;
  objectParent: string;
  source: { objectId: string; path: string };
  proposal: { objectId: string; path: string };
  token: string;
  helper: BtrfsNativeHelper;
  signal: AbortSignal;
}): Promise<{
  source: string;
  proposal: string;
  close(): Promise<void>;
}> {
  const create = async (
    label: "source" | "proposal",
    object: { objectId: string; path: string },
  ) => {
    const parent = path.join(
      "/run",
      `pi-workflow-inventory-${input.token.slice(0, 32)}-${label}`,
    );
    await fs.promises.mkdir(parent, { mode: 0o711 });
    await fs.promises.chmod(parent, 0o711);
    const target = path.join(parent, "inventory");
    await fs.promises.mkdir(target, { mode: 0o700 });
    await fs.promises.chmod(target, 0o700);
    const inspection = await input.helper.inspect(
      object.path,
      input.signal,
    );
    if (!inspection.readOnly) {
      throw new Error("Inventory view source is not immutable");
    }
    const response = await runInventoryViewNative(
      input.helperPath,
      [
        "create",
        "inventory",
        input.objectParent,
        object.objectId,
        parent,
        inspection.filesystemUuid,
        inspection.metadataUuid,
        inspection.subvolumeUuid,
        inspection.parentUuid,
        inspection.receivedUuid,
        inspection.subvolumeId,
      ],
      input.signal,
    );
    if (
      response.ok !== true
      || response.operation !== "create"
      || response.role !== "inventory"
      || response.readOnly !== true
      || String(response.viewUid) !== String(response.sourceUid)
      || String(response.viewGid) !== String(response.sourceGid)
      || typeof response.viewMountId !== "string"
    ) {
      throw new Error("Inventory read view changed exact authority");
    }
    return {
      path: target,
      async close() {
        const detached = await runInventoryViewNative(
          input.helperPath,
          [
            "detach",
            "inventory",
            parent,
            response.viewMountId as string,
          ],
        );
        if (
          detached.ok !== true
          || detached.operation !== "detach"
          || detached.role !== "inventory"
          || detached.mountId !== response.viewMountId
        ) {
          throw new Error("Inventory read view detach changed authority");
        }
        await fs.promises.rmdir(target);
        await fs.promises.rmdir(parent);
      },
    };
  };
  const source = await create("source", input.source);
  let proposal: Awaited<ReturnType<typeof create>>;
  try {
    proposal = await create("proposal", input.proposal);
  } catch (error) {
    await source.close();
    throw error;
  }
  return {
    source: source.path,
    proposal: proposal.path,
    async close() {
      await proposal.close();
      await source.close();
    },
  };
}

function runInventoryViewNative(
  executable: string,
  argv: string[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const child = spawn(executable, argv, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
    ...(signal ? { signal } : {}),
  });
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  child.stdout.on("data", chunk => {
    stdout = appendNativeOutput(stdout, chunk);
  });
  child.stderr.on("data", chunk => {
    stderr = appendNativeOutput(stderr, chunk);
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      try {
        const lines = stdout.toString("utf8").trim().split("\n");
        if (lines.length !== 1 || !lines[0]) {
          throw new Error("Inventory view helper emitted invalid output");
        }
        const value = JSON.parse(lines[0]) as Record<string, unknown>;
        if (code !== 0) {
          throw new Error(
            `Inventory view helper rejected: ${
              stderr.toString("utf8").trim()
              || JSON.stringify(value)
            }`,
          );
        }
        resolve(value);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function assertReviewedRootBinary(
  target: string,
  expectedHash: string,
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
      || status.uid !== 0
      || status.gid !== 0
      || status.nlink !== 1
      || (status.mode & 0o022) !== 0
      || sha256(await handle.readFile()) !== expectedHash
    ) {
      throw new Error(`Proposal retirement broker changed: ${target}`);
    }
  } finally {
    await handle.close();
  }
}

async function runRetirementBroker(input: {
  broker: string;
  parent: string;
  objectId: string;
  inspection: Awaited<ReturnType<BtrfsNativeHelper["inspect"]>>;
  signal: AbortSignal;
}): Promise<void> {
  const parent = await fs.promises.open(
    input.parent,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
  const status = await parent.stat();
  let child;
  try {
    child = spawn(input.broker, [
      "delete-subvolume",
      input.objectId,
      input.inspection.filesystemUuid,
      input.inspection.metadataUuid,
      input.inspection.subvolumeUuid,
      input.inspection.parentUuid,
      "0",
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
      signal: input.signal,
    });
  } finally {
    await parent.close();
  }
  if (!child.stdout || !child.stderr) {
    child.kill("SIGKILL");
    throw new Error("Proposal retirement broker lacks evidence pipes");
  }
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  child.stdout.on("data", chunk => {
    stdout = appendNativeOutput(stdout, chunk);
  });
  child.stderr.on("data", chunk => {
    stderr = appendNativeOutput(stderr, chunk);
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
            `Proposal mutable retirement failed: ${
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

function appendNativeOutput(
  current: Buffer<ArrayBuffer>,
  chunk: unknown,
): Buffer<ArrayBuffer> {
  return Buffer.concat([
    current,
    Buffer.from(chunk as Uint8Array).subarray(
      0,
      Math.max(0, 64 * 1024 - current.length),
    ),
  ]);
}

async function writeOrVerifyJson(target: string, value: unknown): Promise<void> {
  const bytes = `${stableJson(value)}\n`;
  try {
    const handle = await fs.promises.open(target, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (await fs.promises.readFile(target, "utf8") !== bytes) {
      throw new Error(`Proposal evidence ${target} changed identity`);
    }
  }
}

function nativeRuntimeRoot(): string {
  const moduleRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
  return path.basename(moduleRoot) === "dist"
    || fs.existsSync(path.join(moduleRoot, "release.json"))
    ? moduleRoot
    : path.join(moduleRoot, "dist");
}

function assertPrivilegedProposalBoundary(): void {
  if ((process.geteuid?.() ?? -1) !== 0) {
    throw new Error(
      "Proposal physical execution requires the reviewed privileged boundary; production admission remains disabled",
    );
  }
}
