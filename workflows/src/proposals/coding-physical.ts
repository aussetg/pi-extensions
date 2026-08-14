import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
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
  ProposalSystemServiceController,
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
import {
  btrfsPhysicalAuthority,
  BtrfsNativeHelper,
} from "../workspaces/btrfs-native.js";
import {
  WorkflowCompositeProposalObjectStore,
} from "../workspaces/auxiliary-root-runtime.js";
import {
  createWorkflowProjectPrefixView,
} from "../workspaces/project-prefix-view.js";
import {
  assertWorkflowStorageReserve,
} from "../workspaces/storage-policy.js";
import {
  WorkflowProposalBtrfsPhysicalObserver,
  proposalPhysicalAuthority,
  proposalPhysicalAuthorityHash,
  type WorkflowProposalBtrfsObject,
  type WorkflowProposalBtrfsSourceObject,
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
} from "./settlement-contract.js";
import type {
  ProposalObservedInventory,
  ProposalProtectedSet,
  ProposalSettlementState,
} from "./settlement-types.js";
import {
  BtrfsProposalProjectionInspector,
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
  ProposalSettlementReview,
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
  ProposalCodingWorkspaceRuntime,
} from "./coding-lifecycle.js";
import type {
  VerificationProfileSnapshot,
} from "../verification/profiles.js";
import {
  WorkflowAuxiliaryProjectionInspector,
} from "./auxiliary-projection.js";
import {
  WorkflowPrivilegedPhysicalClient,
} from "../runtime/privileged-physical-client.js";
import {
  WorkflowWorkspaceGraph,
  type WorkflowMutableWorkspaceRoot,
  type WorkflowWorkspaceCheckpoint,
} from "../workspaces/workspace-graph.js";

interface ProjectionRuntime {
  final: WorkflowProposalBtrfsObject;
}

/**
 * Selected physical composition. All privileged classes still require the
 * reviewed root-side boundary and retain productionAdmission=false.
 */
export class WorkflowProposalCodingPhysicalBoundary
implements ProposalCodingPhysicalBoundary {
  private readonly nativeRoot = nativeRuntimeRoot();
  private readonly helper: BtrfsNativeHelper;
  private physicalClient?: Promise<WorkflowPrivilegedPhysicalClient>;
  private readonly command = new SandboxedCommandExecutor();
  private readonly systemd = new ProposalSystemServiceController({
    managerPath: path.join(
      this.nativeRoot,
      "native",
      "workflow-systemd-client",
    ),
  });
  readonly workspaceGraph: WorkflowWorkspaceGraph;
  private readonly projections = new Map<
    string,
    ProjectionRuntime
  >();
  private treeSequestered = false;

  constructor(readonly options: {
    runDir: string;
    runDatabase: WorkflowRunDatabase;
    resources: WorkflowStaticEffectResources;
    safety: SafetyConfiguration;
    project: WorkflowProposalProjectContext;
    workspaceGraph: WorkflowWorkspaceGraph;
    now?: () => Date;
  }) {
    this.helper = new BtrfsNativeHelper({
      helperPath: path.join(
        this.nativeRoot,
        "native",
        "workflow-btrfs-helper-client",
      ),
      runId: options.runDatabase.readRun().runId,
      quotaFilesystemUuids: options.runDatabase.listRunStorageQuotas()
        .map(quota => quota.filesystemUuid),
    });
    this.workspaceGraph = options.workspaceGraph;
  }

  async prepareMutation(input: {
    state: ProposalSettlementState;
    signal: AbortSignal;
  }): Promise<void> {
    input.signal.throwIfAborted();
    assertPrivilegedProposalBoundary();
    const composite = this.options.project.storage.objects
      instanceof WorkflowCompositeProposalObjectStore
      ? this.options.project.storage.objects
      : undefined;
    await Promise.all([
      this.options.project.storage.treesDir,
      ...(composite?.auxiliaryRoots.map(
        auxiliary => auxiliary.objects.treesDir,
      ) ?? []),
    ].map(root => assertWorkflowStorageReserve(root, "mutation")));
    if (this.treeSequestered) return;
    const target = this.options.project.storage.treesDir;
    const before = await fs.promises.lstat(target);
    if (
      !before.isDirectory()
      || before.isSymbolicLink()
      || before.uid !== 0
      || before.gid !== 0
      || (before.mode & 0o7777) !== 0o755
    ) {
      throw new Error("Proposal tree parent changed physical custody");
    }
    this.treeSequestered = true;
  }

  async prepareWorkspace(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingWorkspaceRuntime> {
    await this.openRootWorkspace(input.writable, input.signal);
    return {
      workspace: await this.workspaceGraph.workspaceForScope({
        scopeId: this.options.runDatabase.readRun().rootScopeId,
        access: "write",
        signal: input.signal,
      }),
    };
  }

  async createWorkspace(input: {
    state: ProposalSettlementState;
    source: WorkflowProposalBtrfsSourceObject;
    signal: AbortSignal;
  }): Promise<WorkflowProposalBtrfsObject> {
    const workspace = await this.workspaceGraph.createRootWorkspace({
      create: async () =>
        await this.options.project.storage.objects.createSnapshot({
          binding: input.state.reservation.writableObject,
          source: input.source,
          createdAt: this.timestamp(),
          signal: input.signal,
        }),
      describe: async writable =>
        await this.describeRootWorkspace(writable, input.signal),
      signal: input.signal,
    });
    await this.chargeObject(workspace, input.signal);
    return workspace;
  }

  async workspaceForScope(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    scopeId: string;
    signal: AbortSignal;
  }): Promise<ProposalCodingWorkspaceRuntime> {
    await this.openRootWorkspace(input.writable, input.signal);
    return {
      workspace: await this.workspaceGraph.workspaceForScope({
        scopeId: input.scopeId,
        access: "write",
        signal: input.signal,
      }),
    };
  }

  async forkScopes(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    operationId: string;
    parentScopeId: string;
    childScopes: Array<{ scopeId: string; laneKey?: string }>;
    signal: AbortSignal;
  }): Promise<void> {
    await this.openRootWorkspace(input.writable, input.signal);
    await this.workspaceGraph.fork({
      operationId: input.operationId,
      parentScopeId: input.parentScopeId,
      childScopes: input.childScopes,
      signal: input.signal,
    });
  }

  async joinScopes(input: {
    operationId: string;
    lanes: Array<{
      scopeId: string;
      outcome: "success" | "failure" | "cancelled";
      terminalKey: string;
    }>;
    signal: AbortSignal;
  }): Promise<void> {
    await this.workspaceGraph.join(input);
  }

  async recoverWorkspaceGraph(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<void> {
    await this.openRootWorkspace(input.writable, input.signal);
    await this.workspaceGraph.recover({ signal: input.signal });
  }

  async checkpointAgent(input: {
    state: ProposalSettlementState;
    operationId: string;
    scopeId: string;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpoint> {
    return await this.workspaceGraph.checkpoint({
      operationId: input.operationId,
      scopeId: input.scopeId,
      signal: input.signal,
    });
  }

  async checkpointExperiment(input: {
    state: ProposalSettlementState;
    operationId: string;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpoint> {
    return await this.workspaceGraph.checkpoint({
      operationId: input.operationId,
      scopeId: this.options.runDatabase.readRun().rootScopeId,
      signal: input.signal,
    });
  }

  async restoreExperimentCheckpoint(
    value: unknown,
    _state: ProposalSettlementState,
    signal: AbortSignal,
  ): Promise<WorkflowWorkspaceCheckpoint> {
    return await this.workspaceGraph.restoreCheckpoint(value, signal);
  }

  async experimentCheckpointView(
    checkpointValue: WorkflowWorkspaceCheckpoint,
    state: ProposalSettlementState,
    signal: AbortSignal,
  ): Promise<{ root: string; cwd: string }> {
    await this.restoreExperimentCheckpoint(
      checkpointValue,
      state,
      signal,
    );
    return await this.workspaceGraph.checkpointView(
      checkpointValue,
      signal,
    );
  }

  async restoreExperiment(input: {
    state: ProposalSettlementState;
    reference: WorkflowWorkspaceCheckpoint;
    candidate: WorkflowWorkspaceCheckpoint;
    writePaths: readonly string[];
    operationId: string;
    signal: AbortSignal;
  }): Promise<{ stateHash: string; receiptHash: string }> {
    if (
      !this.workspaceGraph.rootObjectId
      || !this.workspaceGraph.rootGenerationId
    ) {
      throw new Error("Proposal experiment restore lacks mutable W");
    }
    const reference = await this.restoreExperimentCheckpoint(
      input.reference,
      input.state,
      input.signal,
    );
    const candidate = await this.restoreExperimentCheckpoint(
      input.candidate,
      input.state,
      input.signal,
    );
    // writePaths admits the experiment's mutation scope. It never limits
    // rollback: replacement always derives every accepted checkpoint root.
    normalizeExperimentWritePaths(input.writePaths);
    const rootScopeId = this.options.runDatabase.readRun().rootScopeId;
    const restored = await this.workspaceGraph
      .replaceScopeWorkspaceFromCheckpoint({
        scopeId: rootScopeId,
        operationId: input.operationId,
        sourceCheckpointId: candidate.checkpointId,
        targetCheckpointId: reference.checkpointId,
        signal: input.signal,
      });
    return {
      stateHash: restored.stateHash,
      receiptHash: restored.receiptHash,
    };
  }

  async capture(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }) {
    if (!this.workspaceGraph.rootObjectId) {
      throw new Error(
        "Proposal capture lacks the prepared exact workspace",
      );
    }
    await this.workspaceGraph.releaseRootView();
    const writable = await this.currentProposalWorkspace(input);
    const proposal = await this.options.project.storage.objects
      .createSnapshot({
        binding: input.state.reservation.proposalObject,
        source: writable,
        createdAt: this.timestamp(),
        signal: input.signal,
      });
    await this.chargeObject(proposal, input.signal);
    return { proposal };
  }

  async inventory(input: {
    state: ProposalSettlementState;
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

  private async collectInventoryRoot(input: {
    state: ProposalSettlementState;
    source: {
      objectId: string;
      path: string;
      authority: ReturnType<typeof btrfsPhysicalAuthority>;
      receiptHash: string;
    };
    proposal: {
      objectId: string;
      path: string;
      inspection: WorkflowProposalBtrfsObject["inspection"];
      receiptHash: string;
    };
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
    state: ProposalSettlementState;
    signal: AbortSignal;
  }): Promise<{ review: ProposalSettlementReview }> {
    let state = this.state(input.state.reservation.transitionId);
    const selection = state.selection;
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
        "/run/user/1000",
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
          evidenceDirectory: projectionDirectory,
          publicationAttemptId: `publication_${stableHash({
            transitionId: state.reservation.transitionId,
            selectionId: selection.selectionId,
          }).slice(7, 39)}`,
          signal: input.signal,
        });
      } finally {
        await removePublisherViews(publisherViewParent)
          .catch(() => undefined);
      }
      projection = {
        final: created.final,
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
          cwdRelative: this.options.project.cwdRelative,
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
          workspaceCwd: finalView?.cwd ?? semanticObjectPath(
            semanticObjectPath(
              projection.final.path,
              this.options.project.projectRelative,
            ),
            this.options.project.cwdRelative,
          ),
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

  async settleAndApply(input: {
    state: ProposalSettlementState;
    signal: AbortSignal;
  }): Promise<ProposalCodingApplicationResult> {
    const selection = input.state.selection;
    if (!selection) throw new Error("Settlement lacks selection");
    const projection = this.projections.get(selection.selectionId)
      ?? await this.restoreProjection(
        input.state,
        selection.selectionId,
      );
    if (!projection) {
      throw new Error("Settlement restart lost projection result");
    }
    const activeWorkspace = await this.currentProposalWorkspace({
      state: input.state,
      writable: await this.proposalWritableFromState(
        input.state,
        input.signal,
      ),
      signal: input.signal,
    });
    const originalWritable = input.state.objectReceipts.find(receipt =>
      receipt.objectId === input.state.reservation.writableObject.objectId);
    const replacementGeneration = this.options.runDatabase
      .readWorkspaceGeneration(
        this.options.runDatabase.readScopeWorkspace(
          this.options.runDatabase.readRun().rootScopeId,
        )!.generationId,
      );
    await new WorkflowProposalSettlementService(
      this.options.project.database,
      new WorkflowProposalBtrfsPhysicalObserver(
        this.options.project.storageRoot,
        this.helper,
        this.options.now,
        this.options.project.projectRelative,
      ),
      this.options.now,
      {
        objectId: activeWorkspace.objectId,
        inspection: activeWorkspace.inspection,
        ...(originalWritable && replacementGeneration?.sourceCheckpointId
          ? {
              originalReceiptHash: originalWritable.receiptHash,
              generationId: replacementGeneration.generationId,
              authorityHash: replacementGeneration.authorityHash,
              sourceCheckpointId:
                replacementGeneration.sourceCheckpointId,
            }
          : {}),
      },
    ).settle({
      transitionId: input.state.reservation.transitionId,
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
    await this.retireMutableObjects(this.state(
      input.state.reservation.transitionId,
    ), input.signal);
    await this.workspaceGraph.retire({
      root: true,
      branches: true,
      signal: input.signal,
    });
    await this.releaseTreeParent();
    return {
      status: application.status,
      changedPaths: application.changedPaths,
      receiptHash: application.receiptHash!,
      conflicts: application.conflicts,
    };
  }

  async openRootWorkspace(
    writableObject: WorkflowProposalBtrfsObject,
    signal: AbortSignal,
  ): Promise<void> {
    await this.workspaceGraph.openRootWorkspace({
      ...await this.describeRootWorkspace(writableObject, signal),
      signal,
    });
  }

  private async describeRootWorkspace(
    writableObject: WorkflowProposalBtrfsObject,
    signal: AbortSignal,
  ) {
    const objects = this.options.project.storage.objects;
    const roots: WorkflowMutableWorkspaceRoot[] = [{
      semanticPath: ".",
      objectParent: this.options.project.storage.treesDir,
      projectRelative: this.options.project.projectRelative,
      path: writableObject.path,
      inspection: writableObject.inspection,
    }];
    if (objects instanceof WorkflowCompositeProposalObjectStore) {
      for (const root of objects.auxiliaryRoots) {
        const writable = objects.auxiliaryObject(
          root,
          writableObject.objectId,
        );
        if (!writable || writable.role !== "W" || writable.readOnly) {
          throw new Error(
            `Auxiliary root ${root.semanticPath} lacks exact W`,
          );
        }
        roots.push({
          semanticPath: root.semanticPath,
          objectParent: root.objects.treesDir,
          projectRelative: root.projectRelative,
          path: writable.path,
          inspection: writable.inspection,
        });
      }
    }
    for (const root of roots) {
      root.inspection = await this.helper.inspect(root.path, signal);
    }
    const lineage = this.options.project.database.readAcceptedLineage(
      this.options.project.projectId,
    );
    if (!lineage) throw new Error("Root workspace lost accepted lineage");
    return {
      objectId: writableObject.objectId,
      roots,
      lineageHash: lineage.lineageHash,
      generationAnchorHash: writableObject.binding.bindingHash,
    };
  }

  private async currentProposalWorkspace(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<WorkflowProposalBtrfsObject> {
    const rootScopeId = this.options.runDatabase.readRun().rootScopeId;
    const workspace = this.options.runDatabase.readScopeWorkspace(rootScopeId);
    const generation = workspace
      ? this.options.runDatabase.readWorkspaceGeneration(
          workspace.generationId,
        )
      : undefined;
    if (
      workspace?.generationId === this.workspaceGraph.rootGenerationId
      && generation?.sourceCheckpointId === undefined
    ) {
      return input.writable;
    }
    if (
      !workspace
      || !generation
      || workspace.objectId !== input.state.reservation.writableObject.objectId
      || generation.objectId !== workspace.objectId
      || generation.storageName !== workspace.objectId
      || generation.state !== "active"
    ) {
      throw new Error("Proposal capture lost active workspace generation");
    }
    const primary = generation.roots[0];
    if (!primary || primary.semanticPath !== ".") {
      throw new Error("Proposal capture lacks its primary workspace root");
    }
    const inspection = await this.helper.inspect(
      path.join(primary.objectParent, generation.storageName),
      input.signal,
    );
    const authority = proposalPhysicalAuthority(inspection);
    const objects = this.options.project.storage.objects;
    if (objects instanceof WorkflowCompositeProposalObjectStore) {
      objects.adoptWorkspaceGeneration({
        binding: input.state.reservation.writableObject,
        roots: generation.roots.map(root => ({
          semanticPath: root.semanticPath,
          inspection: structuredClone(
            root.inspection,
          ) as unknown as WorkflowMutableWorkspaceRoot["inspection"],
        })),
      });
    }
    return {
      objectId: workspace.objectId,
      role: "W",
      authority,
      authorityHash: proposalPhysicalAuthorityHash(authority),
      receiptHash: stableHash({
        format: "pi-workflow-replacement-proposal-source",
        transitionId: input.state.reservation.transitionId,
        generationId: generation.generationId,
        authority,
      }),
      readOnly: false,
      binding: input.state.reservation.writableObject,
      receipt: input.writable.receipt,
      inspection,
      snapshotIoctlErrno: 17,
      path: path.join(primary.objectParent, generation.storageName),
    };
  }

  private async proposalWritableFromState(
    state: ProposalSettlementState,
    signal: AbortSignal,
  ): Promise<WorkflowProposalBtrfsObject> {
    const binding = state.reservation.writableObject;
    const receipt = state.objectReceipts.find(entry =>
      entry.objectId === binding.objectId);
    if (!receipt) {
      throw new Error("Proposal W lost its original durable receipt");
    }
    const generation = this.options.runDatabase.readScopeWorkspace(
      this.options.runDatabase.readRun().rootScopeId,
    );
    if (!generation) throw new Error("Proposal W lost its workspace scope");
    if (
      generation.generationId
        === this.workspaceGraph.rootGenerationId
      && generation.authorityHash !== this.options.runDatabase
        .readWorkspaceGeneration(generation.generationId)?.authorityHash
    ) {
      throw new Error("Proposal W changed workspace authority");
    }
    const inspection = await this.helper.inspect(
      this.options.project.storage.objects.objectPath(binding.objectId),
      signal,
    );
    return {
      objectId: binding.objectId,
      role: "W",
      authority: receipt.authority,
      authorityHash: receipt.authorityHash,
      receiptHash: receipt.receiptHash,
      readOnly: false,
      binding,
      receipt,
      inspection,
      snapshotIoctlErrno: 17,
      path: this.options.project.storage.objects.objectPath(binding.objectId),
    };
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
    state: ProposalSettlementState,
    selectionId: string,
  ): Promise<ProjectionRuntime | undefined> {
    const selectionObjects = state.selectionObjects?.selectionId === selectionId
      ? state.selectionObjects
      : undefined;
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
    const result = {
      final: objectFromPhysical(
        this.options.project,
        selectionObjects.finalObject,
        finalReceipt,
        physical,
        17,
      ),
    };
    this.projections.set(selectionId, result);
    return result;
  }

  private state(transitionId: string): ProposalSettlementState {
    const state = this.options.project.database.readProposalSettlement(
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

  private async chargeObject(
    object: WorkflowProposalBtrfsObject,
    signal: AbortSignal,
  ): Promise<void> {
    const run = this.options.runDatabase.readRun();
    const roots = [{
      parent: this.options.project.storage.treesDir,
      object,
    }];
    const store = this.options.project.storage.objects;
    if (store instanceof WorkflowCompositeProposalObjectStore) {
      for (const auxiliary of store.auxiliaryRoots) {
        let child = store.auxiliaryObject(
          auxiliary,
          object.objectId,
        );
        if (!child) {
          child = await store.requireAuxiliaryObject(
            auxiliary,
            object.binding,
            object.receipt.createdAt,
            signal,
          );
        }
        if (child) roots.push({
          parent: auxiliary.objects.treesDir,
          object: child,
        });
      }
    }
    for (const root of roots) {
      const quota = this.options.runDatabase.listRunStorageQuotas().find(
        candidate =>
          candidate.filesystemUuid
            === root.object.inspection.filesystemUuid,
      );
      if (!quota) continue;
      if (
        quota.metadataUuid !== root.object.inspection.metadataUuid
        || quota.state !== "active"
      ) {
        throw new Error("Proposal object lacks active quota authority");
      }
      const physical = await (
        this.physicalClient ??= WorkflowPrivilegedPhysicalClient.open(
          this.nativeRoot,
        )
      );
      const observation = await physical.inspectRunQuotaMember({
        root: root.parent,
        runId: run.runId,
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        subvolumeId: root.object.inspection.subvolumeId,
        signal,
      });
      const observedAt = this.timestamp();
      this.options.runDatabase.recordRunStorageQuota({
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        qgroupId: observation.qgroupId,
        statusFlags: observation.statusFlags,
        referencedBytes: observation.referencedBytes,
        exclusiveBytes: observation.exclusiveBytes,
        maximumExclusiveBytes: observation.maximumExclusiveBytes,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-observation",
          runId: run.runId,
          ...observation,
          observedAt,
        }),
        observedAt,
      });
      this.options.runDatabase.recordRunStorageQuotaMember({
        filesystemUuid: quota.filesystemUuid,
        subvolumeId: root.object.inspection.subvolumeId,
        subvolumeUuid: root.object.inspection.subvolumeUuid,
        objectPath: root.object.path,
        authorityHash: stableHash(
          btrfsPhysicalAuthority(root.object.inspection),
        ),
        assignedAt: observedAt,
      });
    }
  }

  private async releaseTreeParent(): Promise<void> {
    if (!this.treeSequestered) return;
    const target = this.options.project.storage.treesDir;
    const before = await fs.promises.lstat(target);
    if (
      !before.isDirectory()
      || before.isSymbolicLink()
      || before.uid !== 0
      || before.gid !== 0
      || (before.mode & 0o7777) !== 0o755
    ) {
      throw new Error("Proposal tree parent left root custody");
    }
    this.treeSequestered = false;
  }

  private async retireMutableObjects(
    state: ProposalSettlementState,
    signal: AbortSignal,
  ): Promise<void> {
    const physical = await (
      this.physicalClient ??= WorkflowPrivilegedPhysicalClient.open(
        this.nativeRoot,
      )
    );
    const selection = state.selectionObjects;
    const objectIds = [
      selection?.curatedObject.objectId,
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
        await physical.retireSubvolume({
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
      const curated = this.objects.auxiliaryObject(
        root,
        input.curated.objectId,
      );
      if (
        !proposal
        || proposal.role !== "P"
        || !proposal.readOnly
        || !curated
        || curated.role !== "C"
        || curated.readOnly
      ) {
        throw new Error(
          `Auxiliary root ${root.semanticPath} lacks exact P/C authority`,
        );
      }
      return {
        semanticPath: root.semanticPath,
        projectRelative: root.projectRelative,
        proposal,
        curated,
      };
    });
    return await this.delegate.publish({
      ...input,
      auxiliaryRoots,
    });
  }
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
  binding: ProposalSettlementState["reservation"]["proposalObject"],
  receipt: ProposalSettlementState["objectReceipts"][number],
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

export function normalizeExperimentWritePaths(input: unknown): string[] {
  if (
    !Array.isArray(input)
    || input.length < 1
    || input.length > 32
    || input.some(value => !isExperimentPath(value))
  ) {
    throw new TypeError(
      "Proposal experiment write paths are invalid",
    );
  }
  return collapseNestedExperimentPaths(
    sortedExperimentPaths(input as string[]),
  );
}

function isExperimentPath(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && !value.startsWith("/")
    && !value.includes("\\")
    && !value.includes("//")
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && !value.split("/").some(component =>
      component === "." || component === ".." || component === ".git")
    && Buffer.byteLength(value) <= 4_096;
}

function sortedExperimentPaths(input: readonly string[]): string[] {
  return [...new Set(input)].sort((left, right) =>
    left.split("/").length - right.split("/").length
    || left.localeCompare(right));
}

function collapseNestedExperimentPaths(paths: readonly string[]): string[] {
  return paths.filter((value, index) =>
    !paths.slice(0, index).some(parent =>
      value.startsWith(`${parent}/`)));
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

async function removePublisherViews(target: string): Promise<void> {
  for (const name of ["curated", "proposal"]) {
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
      "user",
      "1000",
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
  if (
    (process.geteuid?.() ?? -1) !== 1_000
    || (process.getegid?.() ?? -1) !== 1_000
  ) {
    throw new Error(
      "Proposal semantics require the admitted UID-1000 coordinator; production admission remains disabled",
    );
  }
}
