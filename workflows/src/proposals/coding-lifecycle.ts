import fs from "node:fs";
import path from "node:path";
import type {
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import {
  createProposalProducerHandoffTools,
  createProposalReceiverCurationTools,
} from "../agents/proposal-curation-tools.js";
import {
  PROPOSAL_VERIFICATION_TOOL_PARAMETERS,
} from "../agents/proposal-verification-tools.js";
import type {
  JsonValue,
} from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import {
  stableJson,
  toStableJsonValue,
} from "../utils/stable-json.js";
import type {
  WorkflowProposalBtrfsObject,
} from "../workspaces/btrfs-object-store.js";
import type {
  AgentWorkspaceHandle,
} from "../agents/executor.js";
import type {
  DurableWorkflowProposalWriter,
} from "../systemd/proposal-writer.js";
import {
  createProposalCommandAttempt,
  createProposalTransitionCommand,
  createProposalTransitionReservation,
  newProposalTransitionId,
  type ProposalCommandKind,
  type ProposalCommandPayloads,
} from "./handoff-contract.js";
import type {
  ProposalObservedInventory,
  ProposalProtectedSet,
  ProposalTransitionState,
} from "./handoff-types.js";
import {
  WorkflowProposalCuration,
} from "./curation.js";
import type {
  WorkflowProposalProjectContext,
} from "./project-service.js";
import {
  PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION,
} from "./verification-policy.js";
import type {
  ProposalReceiverVerificationReview,
} from "./verification.js";

export interface ProposalCodingCaptureResult {
  proposal: WorkflowProposalBtrfsObject;
  semanticRoot?: string;
}

export interface ProposalCodingInventoryResult {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
}

export interface ProposalCodingReviewedResult {
  review: ProposalReceiverVerificationReview;
}

export interface ProposalCodingApplicationResult {
  status: "applied" | "conflicted";
  changedPaths: string[];
  receiptHash: string;
  conflicts: Array<{
    path: string;
    beforeStateHash: string;
    observedStateHash: string;
    finalStateHash: string;
  }>;
}

export interface ProposalCodingProducerRuntime {
  workspace: Extract<AgentWorkspaceHandle, { mode: "proposal" }>;
  writer: DurableWorkflowProposalWriter;
}

/**
 * Physical proposal boundaries. This interface keeps restart ordering
 * testable without weakening any physical service contract.
 */
export interface ProposalCodingPhysicalBoundary {
  prepareMutation(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<void>;
  prepareProducer(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingProducerRuntime>;
  capture(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingCaptureResult>;
  inventory(input: {
    state: ProposalTransitionState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingInventoryResult>;
  proposalRoot?(input: {
    state: ProposalTransitionState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<string>;
  projectAndVerify(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<ProposalCodingReviewedResult>;
  recordDisposition(input: {
    state: ProposalTransitionState;
    review: ProposalReceiverVerificationReview;
    toolCallId: string;
    disposition: "acknowledge" | "reject" | "revise";
    summary: string;
    signal: AbortSignal;
  }): Promise<ProposalTransitionState>;
  settleAndApply(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<ProposalCodingApplicationResult>;
  close?(): Promise<void>;
}

export interface WorkflowProposalCodingLifecycleOptions {
  runId: string;
  objective: string;
  project: WorkflowProposalProjectContext;
  physical: ProposalCodingPhysicalBoundary;
  now?: () => Date;
}

/**
 * One proposal-native coding session.
 *
 * The producer_handoff tool is the commit-before-capture boundary. The
 * changes_finalize tool is the curation-before-projection boundary. Receiver
 * acknowledgement is the settlement-before-live-apply boundary. Every stage
 * first consults durable proposal state, so coordinator restart does not add
 * another logical producer or receiver.
 */
export class WorkflowProposalCodingLifecycle {
  readonly producerSessionId: string;
  readonly receiverSessionId: string;
  readonly producerTaskId: string;
  private readonly now: () => Date;
  private transitionId?: string;
  private writable?: WorkflowProposalBtrfsObject;
  private proposal?: WorkflowProposalBtrfsObject;
  private proposalSemanticRoot?: string;
  private review?: ProposalReceiverVerificationReview;
  private producerRuntime?: ProposalCodingProducerRuntime;

  constructor(readonly options: WorkflowProposalCodingLifecycleOptions) {
    if (!/^flow_[a-f0-9]{32}$/u.test(options.runId)) {
      throw new TypeError("Proposal coding run id is invalid");
    }
    this.now = options.now ?? (() => new Date());
    const identity = stableHash({
      format: "pi-workflow-proposal-coding-roles",
      runId: options.runId,
      projectId: options.project.projectId,
      objective: options.objective,
    });
    this.producerTaskId = `task:${options.runId}`;
    this.producerSessionId = `session:producer:${identity.slice(7, 39)}`;
    this.receiverSessionId = `session:receiver:${identity.slice(39, 71)}`;
  }

  async initialize(signal: AbortSignal): Promise<ProposalTransitionState> {
    signal.throwIfAborted();
    let state = this.currentOpenTransition();
    if (!state) {
      const lineage = this.options.project.database.readAcceptedLineage(
        this.options.project.projectId,
      );
      if (
        !lineage
        || lineage.acceptedObjectId
          !== this.options.project.accepted.objectId
        || lineage.acceptedObjectReceiptHash
          !== this.options.project.accepted.receiptHash
        || lineage.acceptedAuthorityHash
          !== this.options.project.accepted.authorityHash
      ) {
        throw new Error("Proposal coding launch source is no longer accepted");
      }
      const reservation = createProposalTransitionReservation({
        transitionId: newProposalTransitionId(),
        projectId: this.options.project.projectId,
        source: {
          role: "Q",
          objectId: lineage.acceptedObjectId,
          receiptHash: lineage.acceptedObjectReceiptHash,
          authorityHash: lineage.acceptedAuthorityHash,
          acceptedLineageHash: lineage.lineageHash,
          readOnly: true,
        },
        producerTaskId: this.producerTaskId,
        producerSessionId: this.producerSessionId,
        reservedAt: this.timestamp(),
      });
      state = this.options.project.database.reserveProposalTransition(
        reservation,
      );
    } else if (
      state.reservation.producerTaskId !== this.producerTaskId
      || state.reservation.producerSessionId !== this.producerSessionId
    ) {
      throw new Error(
        `Project mutation epoch ${state.reservation.transitionId} belongs to another run`,
      );
    }
    if (!state) throw new Error("Proposal mutation reservation failed");
    this.transitionId = state.reservation.transitionId;
    await this.options.physical.prepareMutation({ state, signal });

    const writableObjectId = state.reservation.writableObject.objectId;
    const writableReceipt = state.objectReceipts.find(entry =>
      entry.objectId === writableObjectId);
    if (!writableReceipt) {
      this.writable = await this.options.project.storage.objects
        .createSnapshot({
          binding: state.reservation.writableObject,
          source: this.options.project.accepted,
          createdAt: this.timestamp(),
          signal,
        });
      state = this.apply(
        state,
        "record-object",
        { receipt: this.writable.receipt },
        this.writable.receipt.receiptHash,
      );
    } else {
      this.writable = await objectFromReceipt(
        this.options.project,
        state.reservation.writableObject,
        writableReceipt,
        signal,
      );
    }
    return state;
  }

  async producerTools(signal: AbortSignal): Promise<ToolDefinition[]> {
    const state = await this.initialize(signal);
    const curation = this.curation(state);
    return createProposalProducerHandoffTools({
      curation,
      transitionId: state.reservation.transitionId,
      producerSessionId: this.producerSessionId,
    }).map(tool => tool.name !== "producer_handoff"
      ? tool
      : {
          ...tool,
          execute: async (...args: Parameters<typeof tool.execute>) => {
            const params = args[1] as {
              intendedPaths: Array<{
                path: string;
                scope: "exact" | "prefix";
              }>;
            };
            if (
              params.intendedPaths.length > 0
              && !await intendedProposalChanged(
                this.options.project.accepted.path,
                this.producerRuntime?.workspace.root ?? this.writable!.path,
                params.intendedPaths,
              )
            ) {
              throw new Error(
                "Producer handoff requires an actual intended-path change in W",
              );
            }
            return await tool.execute(...args);
          },
        });
  }

  producerHandoffCommitted(): boolean {
    return Boolean(producerHandoffOptional(this.state()));
  }

  async completeProducer(
    signal: AbortSignal,
  ): Promise<ProposalTransitionState> {
    return await this.captureAndInventory(signal);
  }

  async prepareProducer(
    signal: AbortSignal,
  ): Promise<ProposalCodingProducerRuntime> {
    const state = await this.initialize(signal);
    if (!this.producerRuntime) {
      this.producerRuntime = await this.options.physical.prepareProducer({
        state,
        writable: this.writable!,
        signal,
      });
      if (
        this.producerRuntime.workspace.workspace.objectId
          !== state.reservation.writableObject.objectId
        || this.producerRuntime.workspace.workspace.workspaceId
          !== this.producerRuntime.writer.authority.workspaceId
      ) {
        throw new Error("Prepared producer changed writable authority");
      }
    }
    return this.producerRuntime;
  }

  async receiverPrompt(signal: AbortSignal): Promise<string> {
    const state = await this.ensureInventory(signal);
    const curation = this.curation(state);
    const handoff = producerHandoff(state);
    await curation.deliverMessage({
      transitionId: state.reservation.transitionId,
      messageId: handoff.messageId,
      recipientRole: "receiver",
      recipientSessionId: this.receiverSessionId,
      deliveryKey: `coding:${this.options.runId}:receiver`,
      deliver: async () => undefined,
    });
    const binding = curation.createReceiverBinding(
      state.reservation.transitionId,
      this.receiverSessionId,
    );
    return stableJson(curation.receiverPrompt(binding));
  }

  async receiverTools(signal: AbortSignal): Promise<ToolDefinition[]> {
    const promptState = await this.ensureInventory(signal);
    const curation = this.curation(promptState);
    const handoff = producerHandoff(promptState);
    await curation.deliverMessage({
      transitionId: promptState.reservation.transitionId,
      messageId: handoff.messageId,
      recipientRole: "receiver",
      recipientSessionId: this.receiverSessionId,
      deliveryKey: `coding:${this.options.runId}:receiver`,
      deliver: async () => undefined,
    });
    const binding = curation.createReceiverBinding(
      promptState.reservation.transitionId,
      this.receiverSessionId,
    );
    const curationTools = createProposalReceiverCurationTools({
      curation,
      binding,
      actorTurnId: `turn:${this.options.runId}:receiver`,
    }).map(tool => tool.name !== "changes_finalize"
      ? tool
      : {
          ...tool,
          execute: async (...args: Parameters<typeof tool.execute>) => {
            const finalized = await tool.execute(...args);
            const reviewed = await this.ensureReviewed(args[2] ?? signal);
            return toolResult({
              finalized: toStableJsonValue(finalized),
              review: reviewed,
            });
          },
        });
    return [
      ...curationTools,
      ...(["acknowledge", "reject", "revise"] as const).map(disposition =>
        this.dispositionTool(disposition, signal)),
    ];
  }

  state(): ProposalTransitionState {
    if (!this.transitionId) {
      throw new Error("Proposal coding lifecycle is not initialized");
    }
    const state = this.options.project.database.readProposalTransition(
      this.transitionId,
    );
    if (!state) throw new Error("Proposal coding transition disappeared");
    return state;
  }

  private async captureAndInventory(
    signal: AbortSignal,
  ): Promise<ProposalTransitionState> {
    let state = this.state();
    if (!producerHandoffOptional(state)) {
      throw new Error("Producer capture requires durable handoff intent");
    }
    const proposalReceipt = state.objectReceipts.find(entry =>
      entry.objectId === state.reservation.proposalObject.objectId);
    if (!proposalReceipt) {
      const captured = await this.options.physical.capture({
        state,
        writable: this.writable!,
        signal,
      });
      if (
        captured.proposal.binding.bindingHash
          !== state.reservation.proposalObject.bindingHash
        || !captured.proposal.readOnly
      ) {
        throw new Error("Producer capture returned another immutable P");
      }
      this.proposal = captured.proposal;
      this.proposalSemanticRoot = captured.semanticRoot;
      state = this.apply(
        state,
        "record-object",
        { receipt: captured.proposal.receipt },
        captured.proposal.receipt.receiptHash,
      );
    } else {
      this.proposal = await objectFromReceipt(
        this.options.project,
        state.reservation.proposalObject,
        proposalReceipt,
        signal,
      );
    }
    this.proposalSemanticRoot = await this.options.physical.proposalRoot?.({
      state,
      proposal: this.proposal,
      signal,
    }) ?? this.proposalSemanticRoot;
    if (!state.inventory || !state.protectedSet) {
      const observed = await this.options.physical.inventory({
        state,
        proposal: this.proposal,
        signal,
      });
      const artifacts = this.options.project.database
        .stageProposalInventoryArtifacts({
          inventory: observed.inventory,
          protectedSet: observed.protectedSet,
          createdAt: this.timestamp(),
        });
      state = this.apply(
        state,
        "record-inventory",
        {
          inventory: observed.inventory,
          protectedSet: observed.protectedSet,
        },
        stableHash({
          inventory: observed.inventory.inventoryHash,
          protectedSet: observed.protectedSet.protectedSetHash,
        }),
        artifacts,
      );
    }
    const handoff = producerHandoff(state);
    const inventory = state.inventory;
    if (!inventory) {
      throw new Error("Producer capture lost host inventory");
    }
    if (
      handoff.body.intendedPaths.length === 0
      && inventory.entries.length !== 0
    ) {
      throw new Error(
        "Host rejected an empty proposal claim because immutable Q and P differ",
      );
    }
    return state;
  }

  private async ensureInventory(
    signal: AbortSignal,
  ): Promise<ProposalTransitionState> {
    const state = await this.initialize(signal);
    if (state.inventory && state.protectedSet) return state;
    return await this.captureAndInventory(signal);
  }

  private async ensureReviewed(
    signal: AbortSignal,
  ): Promise<ProposalReceiverVerificationReview> {
    const state = this.state();
    if (!state.selections.length) {
      throw new Error("Clean verification requires finalized selection");
    }
    if (
      this.review
      && this.review.selectionId === state.selections.at(-1)!.selectionId
    ) {
      return this.review;
    }
    const reviewed = await this.options.physical.projectAndVerify({
      state,
      signal,
    });
    if (
      reviewed.review.transitionId !== state.reservation.transitionId
      || reviewed.review.selectionId
        !== state.selections.at(-1)!.selectionId
      || reviewed.review.receiverSessionId !== this.receiverSessionId
    ) {
      throw new Error("Proposal review changed receiver authority");
    }
    this.review = reviewed.review;
    return reviewed.review;
  }

  private dispositionTool(
    disposition: "acknowledge" | "reject" | "revise",
    fallbackSignal: AbortSignal,
  ): ToolDefinition {
    const name =
      PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION[disposition];
    return {
      name,
      label: `Proposal ${disposition}`,
      description:
        "Commit one disposition against exact clean proposal evidence.",
      parameters: PROPOSAL_VERIFICATION_TOOL_PARAMETERS,
      executionMode: "sequential",
      execute: async (toolCallId, params, signal) => {
        const activeSignal = signal ?? fallbackSignal;
        const current = this.state();
        if (current.status === "accepted") {
          if (disposition !== "acknowledge") {
            throw new Error(
              "Accepted proposal can replay only acknowledgement",
            );
          }
          const acknowledgement = current.acknowledgements.at(-1);
          const commandId = receiverDispositionCommandId({
            transitionId: current.reservation.transitionId,
            receiverSessionId: this.receiverSessionId,
            toolCallId,
          });
          const committed = this.options.project.database
            .listProposalCommandAttempts(
              current.reservation.transitionId,
              { kind: "record-acknowledgement", limit: 1_024 },
            ).find(entry =>
              entry.attempt.command.commandId === commandId);
          if (
            !acknowledgement
            || !committed
            || acknowledgement.disposition !== "acknowledge"
            || acknowledgement.receiverSessionId
              !== this.receiverSessionId
            || acknowledgement.summary
              !== (params as { summary: string }).summary
          ) {
            throw new Error(
              "Accepted acknowledgement replay changed tool identity",
            );
          }
          const application = await this.options.physical.settleAndApply({
            state: current,
            signal: activeSignal,
          });
          return toolResult({
            disposition,
            ...applicationResponse(application),
            selectionId: acknowledgement.selectionId,
          });
        }
        const review = await this.ensureReviewed(activeSignal);
        if (!review.allowedDispositions.includes(disposition)) {
          throw new Error(
            `Proposal review does not allow ${disposition}`,
          );
        }
        let state = await this.options.physical.recordDisposition({
          state: this.state(),
          review,
          toolCallId,
          disposition,
          summary: (params as { summary: string }).summary,
          signal: activeSignal,
        });
        if (disposition !== "acknowledge") {
          return toolResult({
            disposition,
            status: state.status,
            selectionId: review.selectionId,
          });
        }
        const application = await this.options.physical.settleAndApply({
          state,
          signal: activeSignal,
        });
        state = this.state();
        if (state.status !== "accepted") {
          throw new Error("Acknowledged proposal did not settle accepted");
        }
        return toolResult({
          disposition,
          ...applicationResponse(application),
          selectionId: review.selectionId,
        });
      },
    } as ToolDefinition;
  }

  private currentOpenTransition(): ProposalTransitionState | undefined {
    const open = this.options.project.database.listProposalTransitions({
      projectId: this.options.project.projectId,
      limit: 1_024,
    }).filter(state => [
      "preparing",
      "proposal-ready",
      "curating",
      "physical-ready",
    ].includes(state.status));
    if (open.length > 1) {
      throw new Error("Project has multiple open mutation epochs");
    }
    return open[0];
  }

  private curation(state: ProposalTransitionState): WorkflowProposalCuration {
    return new WorkflowProposalCuration(
      this.options.project.database,
      {
        source: {
          objectId: state.reservation.source.objectId,
          rootPath: this.options.project.storage.objects.objectPath(
            state.reservation.source.objectId,
          ),
          validate: async signal => {
            signal?.throwIfAborted();
          },
        },
        proposal: {
          objectId: state.reservation.proposalObject.objectId,
          rootPath: this.proposalSemanticRoot
            ?? this.options.project.storage.objects.objectPath(
              state.reservation.proposalObject.objectId,
            ),
          validate: async signal => {
            signal?.throwIfAborted();
          },
        },
      },
      this.now,
    );
  }

  private apply<K extends ProposalCommandKind>(
    state: ProposalTransitionState,
    kind: K,
    payload: ProposalCommandPayloads[K],
    evidenceHash: string,
    inventoryArtifacts?: ReturnType<
      WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
    >,
  ): ProposalTransitionState {
    const issuedAt = this.timestamp();
    const commandHash = stableHash({
      format: "pi-workflow-proposal-coding-command",
      transitionId: state.reservation.transitionId,
      kind,
      evidenceHash,
    });
    const commandId = `command_${commandHash.slice(7, 39)}`;
    const attemptId = `attempt_${stableHash({
      format: "pi-workflow-proposal-coding-attempt",
      commandId,
      evidenceHash,
    }).slice(7, 39)}`;
    const application = this.options.project.database.applyProposalCommand({
      attempt: createProposalCommandAttempt({
        attemptId,
        command: createProposalTransitionCommand({
          commandId,
          transitionId: state.reservation.transitionId,
          expectedRevision: state.revision,
          kind,
          payload,
          issuedAt,
        }),
        attemptedAt: issuedAt,
      }),
      ...(inventoryArtifacts ? { inventoryArtifacts } : {}),
    });
    if (
      application.attempt.outcome !== "applied"
      && application.attempt.outcome !== "duplicate"
    ) {
      throw new Error(
        `Proposal coding ${kind} was rejected: ${
          application.attempt.failureClass
            ?? application.attempt.outcome
        }`,
      );
    }
    return application.state;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

async function intendedProposalChanged(
  sourceRoot: string,
  writableRoot: string,
  intended: Array<{ path: string; scope: "exact" | "prefix" }>,
): Promise<boolean> {
  for (const entry of intended) {
    const relative = path.posix.normalize(entry.path);
    if (
      !relative
      || relative === "."
      || path.posix.isAbsolute(relative)
      || relative !== entry.path
      || relative === ".."
      || relative.startsWith("../")
      || relative.split("/").includes(".git")
    ) {
      throw new Error("Producer intended path is unsafe");
    }
    const [source, writable] = await Promise.all([
      proposalPathDigest(sourceRoot, relative),
      proposalPathDigest(writableRoot, relative),
    ]);
    if (source !== writable) return true;
  }
  return false;
}

async function proposalPathDigest(
  root: string,
  relative: string,
): Promise<string> {
  const records: Array<Record<string, unknown>> = [];
  let entries = 0;
  let bytes = 0;
  const visit = async (semantic: string): Promise<void> => {
    if (++entries > 10_000) {
      throw new Error("Producer intended-path validation is too large");
    }
    const target = path.join(root, ...semantic.split("/"));
    let status: fs.Stats;
    try {
      status = await fs.promises.lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        records.push({ path: semantic, kind: "missing" });
        return;
      }
      throw error;
    }
    const mode = status.mode & 0o7777;
    if (status.isSymbolicLink()) {
      records.push({
        path: semantic,
        kind: "symlink",
        mode,
        target: await fs.promises.readlink(target),
      });
      return;
    }
    if (status.isFile()) {
      bytes += status.size;
      if (bytes > 64 * 1024 * 1024) {
        throw new Error("Producer intended-path validation has too many bytes");
      }
      records.push({
        path: semantic,
        kind: "file",
        mode,
        bytes: status.size,
        contentHash: sha256(await fs.promises.readFile(target)),
      });
      return;
    }
    if (!status.isDirectory()) {
      throw new Error("Producer intended path has an unsupported file type");
    }
    records.push({ path: semantic, kind: "directory", mode });
    for (const name of (await fs.promises.readdir(target)).sort()) {
      if (name === ".git") continue;
      await visit(`${semantic}/${name}`);
    }
  };
  await visit(relative);
  return stableHash({
    format: "pi-workflow-producer-intended-path-digest",
    records,
  });
}

async function objectFromReceipt(
  project: WorkflowProposalProjectContext,
  binding: ProposalTransitionState["reservation"]["writableObject"],
  receipt: ProposalTransitionState["objectReceipts"][number],
  signal: AbortSignal,
): Promise<WorkflowProposalBtrfsObject> {
  const inspection = await project.storage.objects.validateObject({
    binding,
    receipt,
  }, signal);
  return {
    objectId: binding.objectId,
    role: binding.role as Exclude<typeof binding.role, "Q">,
    authority: receipt.authority,
    authorityHash: receipt.authorityHash,
    receiptHash: receipt.receiptHash,
    readOnly: receipt.readOnly,
    binding,
    receipt,
    inspection,
    snapshotIoctlErrno: 17,
    path: project.storage.objects.objectPath(binding.objectId),
  };
}

function producerHandoffOptional(state: ProposalTransitionState) {
  return state.messages.find(message => message.kind === "producer-handoff");
}

function producerHandoff(state: ProposalTransitionState) {
  const handoff = producerHandoffOptional(state);
  if (!handoff) throw new Error("Proposal has no producer handoff");
  return handoff;
}

function toolResult(
  value: unknown,
  terminate = false,
): {
  content: Array<{ type: "text"; text: string }>;
  details: { response: JsonValue };
  terminate?: true;
} {
  const response = toStableJsonValue(value);
  return {
    content: [{ type: "text", text: stableJson(response) }],
    details: { response },
    ...(terminate ? { terminate: true as const } : {}),
  };
}

function receiverDispositionCommandId(input: {
  transitionId: string;
  receiverSessionId: string;
  toolCallId: string;
}): string {
  const hash = stableHash({
    format: "pi-workflow-proposal-receiver-disposition-command",
    transitionId: input.transitionId,
    receiverSessionId: input.receiverSessionId,
    toolCallId: input.toolCallId,
  });
  return `command_${hash.slice(7, 39)}`;
}

function applicationResponse(
  application: ProposalCodingApplicationResult,
) {
  return {
    status: application.status,
    changedPaths: application.changedPaths.slice(0, 256),
    changedPathCount: application.changedPaths.length,
    conflicts: application.conflicts.slice(0, 64),
    conflictCount: application.conflicts.length,
    receiptHash: application.receiptHash,
  };
}
