import fs from "node:fs";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentExecutorDescriptor, AgentThinkingLevel } from "../agents/executor.js";
import { sdkAgentWorkerDescriptor } from "../agents/sdk-descriptor.js";
import {
  snapshotAgentResourceModel,
  type AgentResourceCapsuleModel,
} from "../agents/resource-capsule.js";
import type { HostCommandExecutorDescriptor } from "../commands/executor.js";
import { sandboxedCommandExecutorDescriptor } from "../commands/executor-descriptor.js";
import {
  HostMeasurementEnvironmentProvider,
  type MeasurementEnvironmentDescriptor,
} from "../measurements/environment.js";
import {
  projectRoot,
  getAgentDir,
  workflowRunRoot,
  workflowScheduleRoot,
  workflowScheduleInboxRoot,
} from "../persistence/paths.js";
import {
  WorkflowScheduleInboxService,
  type WorkflowScheduleInboxReconciliationReport,
} from "../inbox/service.js";
import type {
  WorkflowScheduleAttention,
} from "../inbox/types.js";
import type {
  WorkflowScheduleInboxCounts,
} from "../inbox/database.js";
import {
  WorkflowRegistry,
  type WorkflowRegistryRefreshOptions,
} from "../registry/structured-workflows.js";
import { WorkflowRunCatalog } from "../persistence/run-catalog.js";
import type { SafetyConfiguration } from "../runtime/durable-types.js";
import {
  prepareWorkflowLaunchTemplate,
  type WorkflowLaunchTemplate,
} from "../runtime/workflow-launch-template.js";
import {
  DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
} from "../runtime/workflow-run-materializer.js";
import { WorkflowCoordinatorService } from "../runtime/coordinator-service.js";
import type { JsonObject } from "../types.js";
import { stableJson } from "../utils/stable-json.js";
import {
  assertWorkflowScheduleContextProject,
  validateWorkflowScheduleAuthority,
} from "./authority.js";
import {
  normalizeWorkflowScheduleCalendarInspection,
  type WorkflowScheduleCalendarInspector,
} from "./calendar.js";
import {
  inspectWorkflowScheduleGlobalAdmission,
} from "./admission.js";
import {
  HostWorkflowScheduleDoctorProbe,
  WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS,
  WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_SCHEDULES,
  createWorkflowScheduleDoctorReport,
  doctorCheck,
  type WorkflowScheduleDoctorCheck,
  type WorkflowScheduleDoctorReport,
  type WorkflowScheduleDoctorSchedule,
  type WorkflowScheduleHostDoctorProbe,
} from "./doctor.js";
import { workflowScheduleErrorMessage as doctorError } from "./errors.js";
import {
  WORKFLOW_SCHEDULE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  createWorkflowScheduleChallenge,
  createWorkflowScheduleDefinition,
  newWorkflowScheduleId,
  normalizeWorkflowScheduleCalendar,
  normalizeWorkflowScheduleProjectBinding,
} from "./contracts.js";
import {
  createWorkflowScheduleReadiness,
  createWorkflowScheduleReview,
  type WorkflowScheduleReadiness,
  type WorkflowScheduleReadinessCheck,
  type WorkflowScheduleReviewRecord,
} from "./review.js";
import {
  WorkflowScheduleRunner,
  type WorkflowScheduleCoordinator,
  type WorkflowScheduleRunResult,
} from "./runner.js";
import {
  WorkflowScheduleDeploymentManager,
  type WorkflowScheduleUnitController,
} from "./deployment.js";
import {
  WorkflowScheduleStore,
  type WorkflowScheduleCatalogEntry,
  type StoredWorkflowSchedule,
} from "./store.js";
import { workflowScheduleLaunchTemplateBinding } from "./template-store.js";
import type {
  WorkflowScheduleCalendar,
  WorkflowScheduleCreateChallengeBody,
  WorkflowScheduleCreator,
  WorkflowScheduleDeleteChallengeBody,
  WorkflowScheduleDefinition,
  WorkflowScheduleId,
  WorkflowScheduleLease,
  WorkflowScheduleProjectBinding,
  WorkflowScheduleReplacementChallengeBody,
} from "./types.js";

export const WORKFLOW_SCHEDULE_CHALLENGE_TTL_MS = 5 * 60_000;
export const WORKFLOW_SCHEDULE_MAXIMUM_PENDING_CHALLENGES = 32;

export interface WorkflowScheduleCreateInput {
  name: string;
  workflow: string;
  args: JsonObject;
  creator: WorkflowScheduleCreator;
  calendar: WorkflowScheduleCalendar;
  lease: WorkflowScheduleLease;
  safety?: SafetyConfiguration;
}

export type WorkflowScheduleReplaceInput =
  WorkflowScheduleCreateInput;

export interface WorkflowScheduleRenewInput {
  creator: WorkflowScheduleCreator;
  lease: WorkflowScheduleLease;
}

export interface WorkflowScheduleReadinessProbeInput {
  scheduleId: WorkflowScheduleId;
  template: WorkflowLaunchTemplate;
  project: WorkflowScheduleProjectBinding;
  calendar: WorkflowScheduleCalendar;
  availableModels: readonly string[];
  defaultModel?: string;
  thinking: AgentThinkingLevel;
}

export interface WorkflowScheduleReadinessProbe {
  inspect(
    input: WorkflowScheduleReadinessProbeInput,
  ): Promise<readonly WorkflowScheduleReadinessCheck[]>;
}

export interface PreparedWorkflowScheduleCreation {
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  review: WorkflowScheduleReviewRecord;
  challenge: WorkflowScheduleCreateChallengeBody & { challengeHash: string };
  expiresAt: string;
}

export interface PreparedWorkflowScheduleReplacement {
  action: "renew" | "replace";
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  review: WorkflowScheduleReviewRecord;
  challenge: WorkflowScheduleReplacementChallengeBody & {
    challengeHash: string;
  };
  expiresAt: string;
}

export interface PreparedWorkflowScheduleDeletion {
  challenge: WorkflowScheduleDeleteChallengeBody & {
    challengeHash: string;
  };
  expiresAt: string;
}

export interface WorkflowScheduleServiceOptions {
  calendarInspector: WorkflowScheduleCalendarInspector;
  readinessProbe: WorkflowScheduleReadinessProbe;
  store?: WorkflowScheduleStore;
  registry?: WorkflowRegistry;
  registryRefreshOptions?: Omit<WorkflowRegistryRefreshOptions, "includeProject">;
  agentExecutor?: AgentExecutorDescriptor;
  commandExecutor?: HostCommandExecutorDescriptor;
  measurementEnvironment?: MeasurementEnvironmentDescriptor;
  catalog?: WorkflowRunCatalog;
  coordinator?: WorkflowScheduleCoordinator;
  unitController?: WorkflowScheduleUnitController;
  doctorProbe?: WorkflowScheduleHostDoctorProbe;
  inbox?: WorkflowScheduleInboxService | false;
  now?: () => Date;
  scheduleId?: () => WorkflowScheduleId;
  challengeTtlMs?: number;
}

interface ScheduleLaunchChoices {
  availableModels: readonly string[];
  availableModelSnapshots: Readonly<
    Record<string, AgentResourceCapsuleModel>
  >;
  agentDir: string;
  defaultModel?: string;
  thinking: AgentThinkingLevel;
}

interface BuildScheduleCreationInput {
  scheduleId: WorkflowScheduleId;
  createdAt: string;
  name: string;
  workflow: string;
  args: JsonObject;
  creator: WorkflowScheduleCreator;
  calendar: WorkflowScheduleCalendar;
  lease: WorkflowScheduleLease;
  safety: SafetyConfiguration;
  choices: ScheduleLaunchChoices;
}

interface BuiltWorkflowSchedule {
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  review: WorkflowScheduleReviewRecord;
}

interface PendingScheduleCreation {
  kind: "create";
  prepared: PreparedWorkflowScheduleCreation;
  input: BuildScheduleCreationInput;
  sessionId: string;
  published: boolean;
}

interface PendingScheduleReplacement {
  kind: "replacement";
  prepared: PreparedWorkflowScheduleReplacement;
  input:
    | {
        action: "replace";
        build: BuildScheduleCreationInput;
      }
    | {
        action: "renew";
        lease: WorkflowScheduleLease;
        creator: WorkflowScheduleCreator;
        createdAt: string;
        choices: ScheduleLaunchChoices;
      };
  currentDefinitionHash: string;
  currentStateRevision: number;
  current: StoredWorkflowSchedule;
  sessionId: string;
  published: boolean;
}

interface PendingScheduleDeletion {
  kind: "delete";
  prepared: PreparedWorkflowScheduleDeletion;
  project: WorkflowScheduleProjectBinding;
  sessionId: string;
}

type PendingScheduleChallenge =
  | PendingScheduleCreation
  | PendingScheduleReplacement
  | PendingScheduleDeletion;

/**
 * Human-session boundary for reviewing and mutating exact recurring
 * authority. Creation and replacement never launch a run; new and revived
 * schedules remain paused until an explicit revalidated resume.
 */
export class WorkflowScheduleService {
  readonly store: WorkflowScheduleStore;
  readonly registry: WorkflowRegistry;
  readonly runner: WorkflowScheduleRunner;
  readonly deployment: WorkflowScheduleDeploymentManager;
  readonly inbox?: WorkflowScheduleInboxService;
  private readonly calendarInspector: WorkflowScheduleCalendarInspector;
  private readonly readinessProbe: WorkflowScheduleReadinessProbe;
  private readonly doctorProbe: WorkflowScheduleHostDoctorProbe;
  private readonly registryRefreshOptions:
    Omit<WorkflowRegistryRefreshOptions, "includeProject">;
  private readonly agentExecutor: AgentExecutorDescriptor;
  private readonly commandExecutor: HostCommandExecutorDescriptor;
  private readonly measurementEnvironment: MeasurementEnvironmentDescriptor;
  private readonly now: () => Date;
  private readonly scheduleId: () => WorkflowScheduleId;
  private readonly challengeTtlMs: number;
  private readonly pending = new Map<string, PendingScheduleChallenge>();

  constructor(
    private readonly pi: Pick<ExtensionAPI, "getThinkingLevel">,
    options: WorkflowScheduleServiceOptions,
  ) {
    this.calendarInspector = options.calendarInspector;
    this.readinessProbe = options.readinessProbe;
    this.doctorProbe = options.doctorProbe
      ?? new HostWorkflowScheduleDoctorProbe();
    this.store = options.store ?? new WorkflowScheduleStore();
    this.registry = options.registry ?? new WorkflowRegistry();
    this.registryRefreshOptions = options.registryRefreshOptions ?? {};
    this.agentExecutor = options.agentExecutor ?? sdkAgentWorkerDescriptor();
    this.commandExecutor = options.commandExecutor
      ?? sandboxedCommandExecutorDescriptor();
    this.measurementEnvironment = options.measurementEnvironment
      ?? new HostMeasurementEnvironmentProvider().describe();
    this.now = options.now ?? (() => new Date());
    this.scheduleId = options.scheduleId ?? newWorkflowScheduleId;
    this.challengeTtlMs = options.challengeTtlMs
      ?? WORKFLOW_SCHEDULE_CHALLENGE_TTL_MS;
    if (!Number.isSafeInteger(this.challengeTtlMs)
      || this.challengeTtlMs < 1
      || this.challengeTtlMs > 60 * 60_000) {
      throw new TypeError("Invalid workflow schedule challenge lifetime");
    }
    const catalog = options.catalog ?? new WorkflowRunCatalog();
    this.inbox = options.inbox === false
      ? undefined
      : options.inbox ?? defaultInbox(this.store, catalog, this.now);
    this.runner = new WorkflowScheduleRunner({
      store: this.store,
      catalog,
      coordinator: options.coordinator ?? new WorkflowCoordinatorService(),
      now: this.now,
      inbox: this.inbox ?? false,
    });
    this.deployment = new WorkflowScheduleDeploymentManager({
      store: this.store,
      ...(options.unitController
        ? { units: options.unitController }
        : {}),
    });
  }

  async prepareCreate(
    input: WorkflowScheduleCreateInput,
    ctx: ExtensionContext,
  ): Promise<PreparedWorkflowScheduleCreation> {
    this.prunePending();
    const request = structuredClone(input);
    const createdAt = currentIso(this.now);
    const choices = launchChoices(ctx, this.pi.getThinkingLevel());
    const built = this.prepareCreation(await this.build({
      scheduleId: this.scheduleId(),
      createdAt,
      name: request.name,
      workflow: request.workflow,
      args: request.args,
      creator: request.creator,
      calendar: normalizeWorkflowScheduleCalendar(request.calendar),
      lease: request.lease,
      safety: structuredClone(
        request.safety ?? DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      ),
      choices,
    }, ctx));
    const expiresAt = challengeExpiry(createdAt, this.challengeTtlMs);
    const prepared = Object.freeze({
      ...built,
      expiresAt,
    });
    const pendingInput: BuildScheduleCreationInput = {
      scheduleId: prepared.definition.scheduleId,
      createdAt: prepared.definition.createdAt,
      name: prepared.definition.name,
      workflow: prepared.template.invocation.workflowId,
      args: prepared.template.invocation.input,
      creator: prepared.definition.creator,
      calendar: prepared.definition.calendar,
      lease: prepared.definition.execution.lease,
      safety: prepared.definition.safety,
      choices,
    };
    this.admitPending(prepared.challenge.challengeHash, {
      kind: "create",
      prepared,
      input: pendingInput,
      sessionId: contextSessionId(ctx),
      published: false,
    });
    return prepared;
  }

  async confirmCreate(
    challengeHash: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    this.prunePending();
    const candidate = this.pending.get(challengeHash);
    if (!candidate || candidate.kind !== "create") {
      throw new Error("Workflow schedule creation challenge is stale");
    }
    const pending = candidate;
    this.assertPendingSession(
      pending,
      challengeHash,
      ctx,
      "creation",
    );
    const now = currentIso(this.now);
    if (pending.published) {
      await this.inspectPublished(pending);
      return await this.deployment.reconcile(
        pending.prepared.definition.scheduleId,
      );
    }

    let rebuilt: Omit<PreparedWorkflowScheduleCreation, "expiresAt">;
    try {
      rebuilt = this.prepareCreation(await this.build({
        ...pending.input,
        choices: {
          ...pending.input.choices,
          availableModels: availableModelIds(ctx),
          availableModelSnapshots: launchChoices(
            ctx,
            pending.input.choices.thinking,
          ).availableModelSnapshots,
        },
      }, ctx));
      if (Date.parse(rebuilt.challenge.nextElapses[0]!) <= Date.parse(now)) {
        throw new Error("The first reviewed workflow schedule elapse has passed");
      }
    } catch (error) {
      this.pending.delete(challengeHash);
      throw new Error("Workflow schedule creation challenge is stale", {
        cause: error,
      });
    }
    if (stableJson(rebuilt) !== stableJson({
      definition: pending.prepared.definition,
      template: pending.prepared.template,
      review: pending.prepared.review,
      challenge: pending.prepared.challenge,
    })) {
      this.pending.delete(challengeHash);
      throw new Error(
        "Workflow schedule creation challenge is stale because reviewed authority changed",
      );
    }

    await this.deployment.bootstrap();
    try {
      await this.store.create({
        definition: rebuilt.definition,
        template: rebuilt.template,
        initialStatus: "paused",
        initialUnitProjection: this.deployment.initialIntent(
          rebuilt.definition,
          "paused",
        ),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await this.inspectPublished(pending);
    }
    const stored = await this.deployment.reconcile(
      pending.prepared.definition.scheduleId,
    );
    pending.published = true;
    return stored;
  }

  /**
   * List only schedules whose durable project root belongs to the current
   * command context. Corrupt entries with no trustworthy project binding are
   * deliberately omitted from this project-scoped surface.
   */
  async list(
    ctx: ExtensionContext,
  ): Promise<readonly WorkflowScheduleCatalogEntry[]> {
    const root = await fs.promises.realpath(projectRoot(ctx.cwd));
    return Object.freeze((await this.store.list()).filter(
      entry => entry.definition?.project.root === root,
    ));
  }

  /** Inspect one schedule after proving that its stored project path matches. */
  async inspect(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    return await this.resolveForReplacement(reference, ctx);
  }

  async refreshInbox(
    ctx: ExtensionContext,
  ): Promise<WorkflowScheduleInboxReconciliationReport> {
    return await this.requireInbox().reconcile(
      await currentProjectRoot(ctx.cwd),
    );
  }

  async listInbox(
    ctx: ExtensionContext,
    options: { includeSeen?: boolean; limit?: number } = {},
  ): Promise<readonly WorkflowScheduleAttention[]> {
    return await this.requireInbox().list(
      await currentProjectRoot(ctx.cwd),
      options,
    );
  }

  async inspectInbox(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<WorkflowScheduleAttention> {
    return await this.requireInbox().inspect(
      await currentProjectRoot(ctx.cwd),
      reference,
    );
  }

  async acknowledgeInbox(
    reference: string | "all",
    ctx: ExtensionContext,
  ): Promise<number> {
    return await this.requireInbox().acknowledge(
      await currentProjectRoot(ctx.cwd),
      reference,
    );
  }

  async clearInbox(
    reference: string | "all",
    ctx: ExtensionContext,
  ): Promise<number> {
    return await this.requireInbox().clear(
      await currentProjectRoot(ctx.cwd),
      reference,
    );
  }

  async inboxCounts(
    ctx: ExtensionContext,
  ): Promise<WorkflowScheduleInboxCounts> {
    return await this.requireInbox().counts(
      await currentProjectRoot(ctx.cwd),
    );
  }

  /**
   * Inspect host and project schedule health without repairing or mutating
   * anything. Every schedule check is bounded and independently fail-closed.
   */
  async doctor(
    ctx: ExtensionContext,
  ): Promise<WorkflowScheduleDoctorReport> {
    const root = await currentProjectRoot(ctx.cwd);
    const generatedAt = currentIso(this.now);
    let host: WorkflowScheduleDoctorCheck[];
    try {
      host = [...await this.doctorProbe.inspect(root)];
    } catch (error) {
      host = [doctorCheck(
        "host-probe",
        "error",
        `Host diagnostics failed: ${doctorError(error)}`,
      )];
    }

    let catalog: WorkflowScheduleCatalogEntry[] = [];
    try {
      catalog = await this.store.list({
        allowPendingUnitProjection: true,
        allowPendingDeletion: true,
      });
    } catch (error) {
      host.push(doctorCheck(
        "schedule-storage",
        "error",
        `Schedule storage is unavailable: ${doctorError(error)}`,
      ));
    }
    const projectEntries = catalog.filter(
      entry => entry.definition?.project.root === root,
    );
    try {
      const admission = await inspectWorkflowScheduleGlobalAdmission({
        store: this.store,
        catalog: this.runner.catalog,
        limit: this.runner.maximumGlobalNonterminalRuns,
      });
      host.push(doctorCheck(
        "global-admission",
        admission.used >= admission.limit ? "warning" : "ok",
        `Global scheduled workflow admission uses ${
          admission.used
        } of ${admission.limit} slots (${
          admission.nonterminalRuns
        } nonterminal runs, ${
          admission.preparingOccurrences
        } preparing occurrences)`,
      ));
    } catch (error) {
      host.push(doctorCheck(
        "global-admission",
        "error",
        `Global scheduled workflow admission is unavailable: ${
          doctorError(error)
        }`,
      ));
    }
    host.push(doctorCheck(
      "schedule-catalog",
      "ok",
      `${projectEntries.length} project workflow schedule${
        projectEntries.length === 1 ? "" : "s"
      } found`,
    ));
    if (projectEntries.length
      > WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_SCHEDULES) {
      host.push(doctorCheck(
        "schedule-limit",
        "warning",
        `Doctor inspected the first ${
          WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_SCHEDULES
        } of ${projectEntries.length} project schedules`,
      ));
    }
    if (host.length > WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS) {
      host = host.slice(
        0,
        WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS,
      );
    }

    const choices = launchChoices(ctx, this.pi.getThinkingLevel());
    const schedules: WorkflowScheduleDoctorSchedule[] = [];
    for (const entry of projectEntries.slice(
      0,
      WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_SCHEDULES,
    )) {
      if (!entry.state || !entry.definition) continue;
      try {
        const stored = await this.store.inspect(entry.scheduleId, {
          allowPendingUnitProjection: true,
          allowPendingDeletion: true,
        });
        schedules.push(await this.diagnoseSchedule(
          stored,
          choices,
          generatedAt,
        ));
      } catch (error) {
        schedules.push(Object.freeze({
          scheduleId: entry.scheduleId,
          name: entry.definition.name,
          stateStatus: entry.state.status,
          checks: Object.freeze([doctorCheck(
            "storage",
            "error",
            `Durable schedule inspection failed: ${doctorError(error)}`,
          )]),
        }));
      }
    }
    return createWorkflowScheduleDoctorReport({
      generatedAt,
      projectRoot: root,
      host,
      schedules,
    });
  }

  async pause(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    const stored = await this.resolveForReplacement(reference, ctx);
    if (stored.state.status === "paused") {
      return await this.deployment.reconcile(stored.state.scheduleId);
    }
    if (stored.state.status !== "enabled") {
      throw new Error(
        `Workflow schedule is ${stored.state.status} and cannot be paused`,
      );
    }
    const transitioned = await this.store.transitionState({
      scheduleId: stored.state.scheduleId,
      expectedStateRevision: stored.state.revision,
      expectedDefinitionHash: stored.state.definitionHash,
      status: "paused",
      at: currentIso(this.now),
    });
    return await this.deployment.reconcile(
      transitioned.state.scheduleId,
    );
  }

  async resume(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    const stored = await this.resolveForCurrentProject(reference, ctx);
    if (stored.state.status !== "paused"
      && stored.state.status !== "enabled") {
      throw new Error(
        `Workflow schedule is ${stored.state.status} and cannot be resumed`,
      );
    }
    return await this.enableAfterRevalidation(stored, ctx);
  }

  async unblock(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    const stored = await this.resolveForCurrentProject(reference, ctx);
    if (stored.state.status !== "blocked") {
      throw new Error(
        `Workflow schedule is ${stored.state.status}, not blocked`,
      );
    }
    return await this.enableAfterRevalidation(stored, ctx);
  }

  async prepareReplace(
    reference: string,
    input: WorkflowScheduleReplaceInput,
    ctx: ExtensionContext,
  ): Promise<PreparedWorkflowScheduleReplacement> {
    this.prunePending();
    const stored = await this.resolveForReplacement(reference, ctx);
    if (stored.state.status === "expired") {
      throw new Error(
        "An expired workflow schedule must be renewed before replacement",
      );
    }
    const request = structuredClone(input);
    const createdAt = currentIso(this.now);
    const choices = launchChoices(ctx, this.pi.getThinkingLevel());
    const build: BuildScheduleCreationInput = {
      scheduleId: stored.state.scheduleId,
      createdAt,
      name: request.name,
      workflow: request.workflow,
      args: request.args,
      creator: request.creator,
      calendar: normalizeWorkflowScheduleCalendar(request.calendar),
      lease: request.lease,
      safety: structuredClone(
        request.safety ?? stored.definition.safety,
      ),
      choices,
    };
    const built = await this.build(build, ctx);
    const prepared = this.prepareReplacement(
      "replace",
      stored,
      built,
      createdAt,
    );
    this.admitPending(prepared.challenge.challengeHash, {
      kind: "replacement",
      prepared,
      input: { action: "replace", build },
      currentDefinitionHash: stored.state.definitionHash,
      currentStateRevision: stored.state.revision,
      current: stored,
      sessionId: contextSessionId(ctx),
      published: false,
    });
    return prepared;
  }

  async prepareRenew(
    reference: string,
    input: WorkflowScheduleRenewInput,
    ctx: ExtensionContext,
  ): Promise<PreparedWorkflowScheduleReplacement> {
    this.prunePending();
    const stored = await this.resolveForCurrentProject(reference, ctx);
    const request = structuredClone(input);
    const createdAt = currentIso(this.now);
    assertRenewalExtendsLease(
      stored,
      request.lease,
      createdAt,
    );
    const choices = launchChoices(ctx, this.pi.getThinkingLevel());
    const built = await this.buildRenewal({
      stored,
      creator: request.creator,
      lease: request.lease,
      createdAt,
      choices,
    }, ctx);
    const prepared = this.prepareReplacement(
      "renew",
      stored,
      built,
      createdAt,
    );
    this.admitPending(prepared.challenge.challengeHash, {
      kind: "replacement",
      prepared,
      input: {
        action: "renew",
        lease: request.lease,
        creator: request.creator,
        createdAt,
        choices,
      },
      currentDefinitionHash: stored.state.definitionHash,
      currentStateRevision: stored.state.revision,
      current: stored,
      sessionId: contextSessionId(ctx),
      published: false,
    });
    return prepared;
  }

  async confirmReplace(
    challengeHash: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    return await this.confirmReplacement(
      challengeHash,
      "replace",
      ctx,
    );
  }

  async confirmRenew(
    challengeHash: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    return await this.confirmReplacement(
      challengeHash,
      "renew",
      ctx,
    );
  }

  async prepareDelete(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<PreparedWorkflowScheduleDeletion> {
    this.prunePending();
    const stored = await this.resolveForReplacement(reference, ctx);
    const challenge = createWorkflowScheduleChallenge({
      action: "delete",
      scheduleId: stored.state.scheduleId,
      definitionHash: stored.state.definitionHash,
      stateRevision: stored.state.revision,
      stateStatus: stored.state.status,
      launchedRuns: stored.state.launchedRuns,
    });
    const prepared = Object.freeze({
      challenge,
      expiresAt: challengeExpiry(
        currentIso(this.now),
        this.challengeTtlMs,
      ),
    });
    this.admitPending(challenge.challengeHash, {
      kind: "delete",
      prepared,
      project: stored.definition.project,
      sessionId: contextSessionId(ctx),
    });
    return prepared;
  }

  async confirmDelete(
    challengeHash: string,
    ctx: ExtensionContext,
  ): Promise<void> {
    this.prunePending();
    const candidate = this.pending.get(challengeHash);
    if (!candidate || candidate.kind !== "delete") {
      throw new Error("Workflow schedule deletion challenge is stale");
    }
    this.assertPendingSession(candidate, challengeHash, ctx, "deletion");
    await assertWorkflowScheduleContextProjectPath(
      ctx.cwd,
      candidate.project.root,
    );
    const challenge = candidate.prepared.challenge;
    try {
      const existing = await this.store.inspect(challenge.scheduleId);
      if (existing.state.definitionHash !== challenge.definitionHash
        || existing.state.revision !== challenge.stateRevision
        || existing.state.status !== challenge.stateStatus
        || existing.state.launchedRuns !== challenge.launchedRuns) {
        this.pending.delete(challengeHash);
        throw new Error(
          "Workflow schedule deletion challenge is stale because the schedule changed",
        );
      }
      await this.inbox?.reconcileSchedule(existing);
    } catch (error) {
      if (!/incomplete deletion/iu.test(
        error instanceof Error ? error.message : String(error),
      )) {
        throw error;
      }
    }
    await this.deployment.deleteSchedule(challenge);
    this.pending.delete(challengeHash);
  }

  /**
   * Admit one manual occurrence through the same durable path later used by
   * timer workers. Paused schedules may be run manually; blocked and expired
   * schedules remain fail closed.
   */
  async runNow(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<WorkflowScheduleRunResult> {
    const resolved = await this.store.resolve(reference);
    if (resolved.error || !resolved.definition) {
      throw new Error(
        resolved.error
          ?? `Workflow schedule ${resolved.scheduleId} is unavailable`,
      );
    }
    await assertWorkflowScheduleContextProject(
      ctx.cwd,
      resolved.definition.project,
    );
    const choices = launchChoices(ctx, this.pi.getThinkingLevel());
    return await this.runner.runManual(resolved.scheduleId, {
      validate: async stored => await validateWorkflowScheduleAuthority({
        stored,
        registry: this.registry,
        registryRefreshOptions: this.registryRefreshOptions,
        availableModels: choices.availableModels,
        availableModelSnapshots: choices.availableModelSnapshots,
        agentDir: choices.agentDir,
        agentExecutor: this.agentExecutor,
        commandExecutor: this.commandExecutor,
        measurementEnvironment: this.measurementEnvironment,
      }),
    });
  }

  private async confirmReplacement(
    challengeHash: string,
    action: "renew" | "replace",
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    this.prunePending();
    const candidate = this.pending.get(challengeHash);
    if (!candidate
      || candidate.kind !== "replacement"
      || candidate.prepared.action !== action) {
      throw new Error(
        `Workflow schedule ${action} challenge is stale`,
      );
    }
    const pending = candidate;
    this.assertPendingSession(pending, challengeHash, ctx, action);

    let current: StoredWorkflowSchedule;
    let resumingIncompleteReplacement = false;
    try {
      current = await this.store.inspect(
        pending.prepared.definition.scheduleId,
      );
      if (current.state.definitionHash
        === pending.prepared.definition.definitionHash) {
        this.assertPublishedReplacement(current, pending);
        pending.published = true;
        return await this.deployment.reconcile(
          current.state.scheduleId,
        );
      }
    } catch (error) {
      if (!/incomplete definition replacement/iu.test(
        error instanceof Error ? error.message : String(error),
      )) {
        throw error;
      }
      current = pending.current;
      resumingIncompleteReplacement = true;
    }
    if (current.state.revision !== pending.currentStateRevision
      || current.state.definitionHash
        !== pending.currentDefinitionHash) {
      this.pending.delete(challengeHash);
      throw new Error(
        `Workflow schedule ${action} challenge is stale because the schedule changed`,
      );
    }

    const choices = pending.input.action === "replace"
      ? {
          ...pending.input.build.choices,
          ...launchChoices(
            ctx,
            pending.input.build.choices.thinking,
          ),
        }
      : {
          ...pending.input.choices,
          ...launchChoices(
            ctx,
            pending.input.choices.thinking,
          ),
        };
    let rebuilt: PreparedWorkflowScheduleReplacement;
    try {
      const built = pending.input.action === "replace"
        ? await this.build({
            ...pending.input.build,
            choices,
          }, ctx)
        : await this.buildRenewal({
            stored: pending.current,
            creator: pending.input.creator,
            lease: pending.input.lease,
            createdAt: pending.input.createdAt,
            choices,
          }, ctx);
      rebuilt = this.prepareReplacement(
        action,
        pending.current,
        built,
        pending.prepared.definition.createdAt,
      );
      if (Date.parse(rebuilt.challenge.nextElapses[0]!)
        <= this.now().getTime()) {
        throw new Error(
          "The first reviewed workflow schedule elapse has passed",
        );
      }
    } catch (error) {
      this.pending.delete(challengeHash);
      throw new Error(
        `Workflow schedule ${action} challenge is stale`,
        { cause: error },
      );
    }
    if (stableJson(rebuilt) !== stableJson(pending.prepared)) {
      this.pending.delete(challengeHash);
      throw new Error(
        `Workflow schedule ${action} challenge is stale because reviewed authority changed`,
      );
    }

    if (!resumingIncompleteReplacement) {
      await this.deployment.quiesce(
        pending.prepared.definition.scheduleId,
      );
    }
    let replaced: StoredWorkflowSchedule;
    try {
      replaced = await this.store.replaceDefinition({
        action,
        expectedStateRevision: pending.currentStateRevision,
        expectedDefinitionHash: pending.currentDefinitionHash,
        definition: pending.prepared.definition,
        template: pending.prepared.template,
        at: pending.prepared.definition.createdAt,
      });
    } catch (error) {
      await this.deployment.reconcile(
        pending.prepared.definition.scheduleId,
      ).catch(() => undefined);
      throw error;
    }
    pending.published = true;
    this.assertPublishedReplacement(replaced, pending);
    return await this.deployment.reconcile(
      replaced.state.scheduleId,
    );
  }

  private requireInbox(): WorkflowScheduleInboxService {
    if (!this.inbox) {
      throw new Error(
        "Workflow schedule inbox is unavailable for this storage layout",
      );
    }
    return this.inbox;
  }

  private async diagnoseSchedule(
    stored: StoredWorkflowSchedule,
    choices: ScheduleLaunchChoices,
    generatedAt: string,
  ): Promise<WorkflowScheduleDoctorSchedule> {
    const checks: WorkflowScheduleDoctorCheck[] = [];
    const add = (
      id: string,
      status: "ok" | "warning" | "error",
      summary: string,
    ): void => {
      if (checks.length < WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS) {
        checks.push(doctorCheck(id, status, summary));
      }
    };

    if (stored.pendingDeletion) {
      add(
        "deletion",
        "error",
        "Schedule has an incomplete durable deletion",
      );
    }
    if (stored.pendingUnitProjection) {
      add(
        "unit-intent",
        "error",
        "Schedule has an incomplete systemd unit projection",
      );
    }
    if (stored.state.status === "blocked") {
      add(
        "state",
        "warning",
        `Schedule is blocked: ${
          stored.state.reason?.summary ?? "no durable reason"
        }`,
      );
    } else if (stored.state.status === "expired") {
      add("state", "warning", "Schedule lease is expired");
    } else {
      add(
        "state",
        "ok",
        `Schedule is ${stored.state.status}`,
      );
    }
    const lease = stored.definition.execution.lease;
    const runLeaseExhausted = lease.maximumRuns !== undefined
      && stored.state.launchedRuns >= lease.maximumRuns;
    const timeLeaseExpired = lease.validUntil !== undefined
      && Date.parse(generatedAt) >= Date.parse(lease.validUntil);
    add(
      "lease",
      runLeaseExhausted || timeLeaseExpired
        ? stored.state.status === "expired" ? "warning" : "error"
        : "ok",
      runLeaseExhausted
        ? "Schedule run lease is exhausted"
        : timeLeaseExpired
          ? "Schedule time lease is expired"
          : "Schedule lease permits another occurrence",
    );

    try {
      await validateWorkflowScheduleAuthority({
        stored,
        registry: this.registry,
        registryRefreshOptions: this.registryRefreshOptions,
        availableModels: choices.availableModels,
        availableModelSnapshots: choices.availableModelSnapshots,
        agentDir: choices.agentDir,
        agentExecutor: this.agentExecutor,
        commandExecutor: this.commandExecutor,
        measurementEnvironment: this.measurementEnvironment,
      });
      add("authority", "ok", "Pinned workflow authority is current");
    } catch (error) {
      add(
        "authority",
        "error",
        `Pinned workflow authority is unavailable: ${doctorError(error)}`,
      );
    }

    try {
      const options = { after: generatedAt, limit: 1 };
      const calendar = normalizeWorkflowScheduleCalendarInspection(
        await this.calendarInspector.inspect(
          stored.definition.calendar,
          options,
        ),
        stored.definition.calendar,
        options,
      );
      add(
        "calendar",
        "ok",
        `Next calendar elapse is ${calendar.nextElapses[0]}`,
      );
    } catch (error) {
      add(
        "calendar",
        "error",
        `Calendar inspection failed: ${doctorError(error)}`,
      );
    }

    try {
      const readiness = createWorkflowScheduleReadiness(
        await this.readinessProbe.inspect({
          scheduleId: stored.state.scheduleId,
          template: stored.template,
          project: stored.definition.project,
          calendar: stored.definition.calendar,
          ...choices,
        }),
      );
      const available = Math.max(
        0,
        WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS - checks.length - 4,
      );
      for (const check of readiness.checks.slice(0, available)) {
        add(
          check.id,
          check.status === "ready"
            ? "ok"
            : check.status === "warning"
              ? "warning"
              : "error",
          check.summary,
        );
      }
      if (readiness.checks.length > available) {
        add(
          "readiness-limit",
          "warning",
          `${readiness.checks.length - available} readiness checks were omitted`,
        );
      }
    } catch (error) {
      add(
        "readiness",
        "error",
        `Unattended readiness inspection failed: ${doctorError(error)}`,
      );
    }

    try {
      const inspection = await this.deployment.units.inspect(
        stored.definition,
      );
      add(
        "unit-projection",
        inspection.exact ? "ok" : "error",
        inspection.exact
          ? "systemd unit projection is exact"
          : "systemd unit projection is missing, unsafe, or drifted",
      );
      add(
        "reconciler",
        inspection.reconcilerEnabled
          && inspection.reconciler?.activeState !== "failed"
          ? "ok"
          : "error",
        inspection.reconcilerEnabled
          && inspection.reconciler?.activeState !== "failed"
          ? "Startup reconciler is enabled"
          : inspection.reconciler?.activeState === "failed"
            ? "Startup reconciler is in a failed state"
            : "Startup reconciler is not enabled",
      );
      const timerExpected = stored.state.status === "enabled";
      const timerMatches = timerExpected
        ? inspection.enabled && inspection.active
        : !inspection.enabled && !inspection.active;
      add(
        "timer",
        timerMatches ? "ok" : "error",
        timerMatches
          ? timerExpected
            ? "Timer is enabled and active"
            : "Timer is disabled for the inactive schedule"
          : timerExpected
            ? "Enabled schedule timer is not enabled and active"
            : "Inactive schedule timer remains enabled or active",
      );
    } catch (error) {
      add(
        "unit-projection",
        "error",
        `systemd unit inspection failed: ${doctorError(error)}`,
      );
    }

    return Object.freeze({
      scheduleId: stored.state.scheduleId,
      name: stored.definition.name,
      stateStatus: stored.state.status,
      checks: Object.freeze(checks),
    });
  }

  private async enableAfterRevalidation(
    stored: StoredWorkflowSchedule,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    const now = currentIso(this.now);
    assertLeasePermitsAnotherRun(
      stored.definition.execution.lease,
      stored.state.launchedRuns,
      now,
    );
    await validateWorkflowScheduleAuthority({
      stored,
      registry: this.registry,
      registryRefreshOptions: this.registryRefreshOptions,
      ...launchChoices(ctx, this.pi.getThinkingLevel()),
      agentExecutor: this.agentExecutor,
      commandExecutor: this.commandExecutor,
      measurementEnvironment: this.measurementEnvironment,
    });
    await this.inspectCurrentReadiness(stored, ctx, now);
    const transitioned = stored.state.status === "enabled"
      ? stored
      : await this.store.transitionState({
          scheduleId: stored.state.scheduleId,
          expectedStateRevision: stored.state.revision,
          expectedDefinitionHash: stored.state.definitionHash,
          status: "enabled",
          at: now,
        });
    return await this.deployment.reconcile(
      transitioned.state.scheduleId,
    );
  }

  private async inspectCurrentReadiness(
    stored: StoredWorkflowSchedule,
    ctx: ExtensionContext,
    after: string,
  ): Promise<void> {
    const calendarOptions = { after, limit: 5 };
    const raw = await this.calendarInspector.inspect(
      stored.definition.calendar,
      calendarOptions,
    );
    const calendar = normalizeWorkflowScheduleCalendarInspection(
      raw,
      stored.definition.calendar,
      calendarOptions,
    );
    if (stableJson(calendar.calendar)
      !== stableJson(stored.definition.calendar)) {
      throw new Error(
        "Workflow schedule calendar authority changed",
      );
    }
    const choices = launchChoices(ctx, this.pi.getThinkingLevel());
    await this.requireUnattendedReadiness({
      scheduleId: stored.state.scheduleId,
      template: stored.template,
      project: stored.definition.project,
      calendar: stored.definition.calendar,
      ...choices,
    });
  }

  private async resolveForCurrentProject(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    const entry = await this.store.resolve(reference);
    if (entry.error || !entry.definition) {
      throw new Error(
        entry.error
          ?? `Workflow schedule ${entry.scheduleId} is unavailable`,
      );
    }
    await assertWorkflowScheduleContextProject(
      ctx.cwd,
      entry.definition.project,
    );
    return await this.store.inspect(entry.scheduleId);
  }

  private async resolveForReplacement(
    reference: string,
    ctx: ExtensionContext,
  ): Promise<StoredWorkflowSchedule> {
    const entry = await this.store.resolve(reference);
    if (entry.error || !entry.definition) {
      throw new Error(
        entry.error
          ?? `Workflow schedule ${entry.scheduleId} is unavailable`,
      );
    }
    await assertWorkflowScheduleContextProjectPath(
      ctx.cwd,
      entry.definition.project.root,
    );
    return await this.store.inspect(entry.scheduleId);
  }

  private async buildRenewal(input: {
    stored: StoredWorkflowSchedule;
    creator: WorkflowScheduleCreator;
    lease: WorkflowScheduleLease;
    createdAt: string;
    choices: ScheduleLaunchChoices;
  }, ctx: ExtensionContext): Promise<BuiltWorkflowSchedule> {
    await assertWorkflowScheduleContextProject(
      ctx.cwd,
      input.stored.definition.project,
    );
    await validateWorkflowScheduleAuthority({
      stored: input.stored,
      registry: this.registry,
      registryRefreshOptions: this.registryRefreshOptions,
      availableModels: input.choices.availableModels,
      availableModelSnapshots: input.choices.availableModelSnapshots,
      agentDir: input.choices.agentDir,
      agentExecutor: this.agentExecutor,
      commandExecutor: this.commandExecutor,
      measurementEnvironment: this.measurementEnvironment,
    });
    const calendarOptions = {
      after: input.createdAt,
      limit: 5,
    };
    const calendar = normalizeWorkflowScheduleCalendarInspection(
      await this.calendarInspector.inspect(
        input.stored.definition.calendar,
        calendarOptions,
      ),
      input.stored.definition.calendar,
      calendarOptions,
    );
    const readiness = await this.requireUnattendedReadiness({
      scheduleId: input.stored.state.scheduleId,
      template: input.stored.template,
      project: input.stored.definition.project,
      calendar: input.stored.definition.calendar,
      ...input.choices,
    });
    const {
      definitionHash: _currentDefinitionHash,
      ...currentDefinitionBody
    } = input.stored.definition;
    const definition = createWorkflowScheduleDefinition({
      ...currentDefinitionBody,
      createdAt: input.createdAt,
      creator: input.creator,
      execution: {
        ...input.stored.definition.execution,
        lease: input.lease,
      },
    });
    const review = createWorkflowScheduleReview({
      definition,
      template: input.stored.template,
      nextElapses: calendar.nextElapses,
      readiness,
    });
    return Object.freeze({
      definition,
      template: input.stored.template,
      review,
    });
  }

  private prepareReplacement(
    action: "renew" | "replace",
    current: StoredWorkflowSchedule,
    built: BuiltWorkflowSchedule,
    createdAt: string,
  ): PreparedWorkflowScheduleReplacement {
    const challenge = createWorkflowScheduleChallenge({
      action,
      scheduleId: current.state.scheduleId,
      currentDefinitionHash: current.state.definitionHash,
      replacementDefinitionHash: built.definition.definitionHash,
      currentStateRevision: current.state.revision,
      reviewHash: built.review.reviewHash,
      nextElapses: [...built.review.nextElapses],
    });
    return Object.freeze({
      action,
      definition: built.definition,
      template: built.template,
      review: built.review,
      challenge,
      expiresAt: challengeExpiry(createdAt, this.challengeTtlMs),
    });
  }

  private assertPublishedReplacement(
    stored: StoredWorkflowSchedule,
    pending: PendingScheduleReplacement,
  ): void {
    if (stored.state.definitionHash
        !== pending.prepared.definition.definitionHash
      || stableJson(
        workflowScheduleLaunchTemplateBinding(stored.template),
      ) !== stableJson(pending.prepared.definition.template)) {
      throw new Error(
        "Published workflow schedule differs from its replacement challenge",
      );
    }
  }

  private assertPendingSession(
    pending: PendingScheduleChallenge,
    challengeHash: string,
    ctx: ExtensionContext,
    label: string,
  ): void {
    if (pending.sessionId !== contextSessionId(ctx)) {
      throw new Error(
        `Workflow schedule ${label} challenge belongs to another session`,
      );
    }
    if (Date.parse(pending.prepared.expiresAt)
      < this.now().getTime()) {
      this.pending.delete(challengeHash);
      throw new Error(
        `Workflow schedule ${label} challenge expired`,
      );
    }
  }

  private async build(
    input: BuildScheduleCreationInput,
    ctx: ExtensionContext,
  ): Promise<BuiltWorkflowSchedule> {
    const project = await bindWorkflowScheduleProject(
      ctx.cwd,
      ctx.isProjectTrusted(),
    );
    const cwd = project.cwd === "."
      ? project.root
      : path.join(project.root, project.cwd);
    await this.registry.refresh(cwd, {
      ...this.registryRefreshOptions,
      includeProject: project.projectTrusted,
    });
    const definitionRef = this.registry.resolve(input.workflow);
    const calendarOptions = {
      after: input.createdAt,
      limit: 5,
    };
    const [template, rawCalendar] = await Promise.all([
      prepareWorkflowLaunchTemplate({
        definition: definitionRef,
        input: input.args,
        authority: "schedule",
        cwd,
        projectTrusted: project.projectTrusted,
        ...input.choices,
        agentExecutor: this.agentExecutor,
        commandExecutor: this.commandExecutor,
        measurementEnvironment: this.measurementEnvironment,
      }),
      this.calendarInspector.inspect(input.calendar, calendarOptions),
    ]);
    const calendar = normalizeWorkflowScheduleCalendarInspection(
      rawCalendar,
      input.calendar,
      calendarOptions,
    );
    const readiness = await this.requireUnattendedReadiness({
      scheduleId: input.scheduleId,
      template,
      project,
      calendar: calendar.calendar,
      ...input.choices,
    });
    const definition = createWorkflowScheduleDefinition({
      formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
      scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
      scheduleId: input.scheduleId,
      name: input.name,
      createdAt: input.createdAt,
      creator: input.creator,
      template: workflowScheduleLaunchTemplateBinding(template),
      project,
      calendar: calendar.calendar,
      execution: {
        overlap: "skip",
        minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
        maximumConsecutiveFailures:
          WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
        lease: input.lease,
      },
      safety: input.safety,
    });
    const review = createWorkflowScheduleReview({
      definition,
      template,
      nextElapses: calendar.nextElapses,
      readiness,
    });
    return Object.freeze({ definition, template, review });
  }

  private prepareCreation(
    built: BuiltWorkflowSchedule,
  ): Omit<PreparedWorkflowScheduleCreation, "expiresAt"> {
    const challenge = createWorkflowScheduleChallenge({
      action: "create",
      scheduleId: built.definition.scheduleId,
      definitionHash: built.definition.definitionHash,
      reviewHash: built.review.reviewHash,
      nextElapses: [...built.review.nextElapses],
    });
    return Object.freeze({ ...built, challenge });
  }

  private async requireUnattendedReadiness(
    input: WorkflowScheduleReadinessProbeInput,
  ): Promise<WorkflowScheduleReadiness> {
    const readiness = createWorkflowScheduleReadiness(
      await this.readinessProbe.inspect(input),
    );
    const blocked = readiness.checks.filter(
      check => check.status === "blocked",
    );
    if (blocked.length) {
      throw new Error(
        `Workflow schedule is not unattended-ready: ${
          blocked.map(check => check.summary).join("; ")
        }`,
      );
    }
    return readiness;
  }

  private async inspectPublished(
    pending: PendingScheduleCreation,
  ): Promise<StoredWorkflowSchedule> {
    const stored = await this.store.inspect(
      pending.prepared.definition.scheduleId,
      { allowPendingUnitProjection: true },
    );
    if (stored.definition.definitionHash
        !== pending.prepared.definition.definitionHash
      || stableJson(workflowScheduleLaunchTemplateBinding(stored.template))
        !== stableJson(pending.prepared.definition.template)) {
      throw new Error(
        "Published workflow schedule differs from its creation challenge",
      );
    }
    return stored;
  }

  private admitPending(
    challengeHash: string,
    value: PendingScheduleChallenge,
  ): void {
    while (this.pending.size >= WORKFLOW_SCHEDULE_MAXIMUM_PENDING_CHALLENGES) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pending.delete(oldest);
    }
    this.pending.set(challengeHash, value);
  }

  private prunePending(): void {
    const now = this.now().getTime();
    if (!Number.isFinite(now)) throw new TypeError("Invalid workflow schedule clock");
    for (const [hash, value] of this.pending) {
      if (Date.parse(value.prepared.expiresAt) < now) this.pending.delete(hash);
    }
  }
}

function challengeExpiry(createdAt: string, ttlMs: number): string {
  return new Date(Date.parse(createdAt) + ttlMs).toISOString();
}

function assertLeasePermitsAnotherRun(
  lease: WorkflowScheduleLease,
  launchedRuns: number,
  now: string,
): void {
  if (lease.maximumRuns !== undefined
    && launchedRuns >= lease.maximumRuns) {
    throw new Error("Workflow schedule run lease is exhausted");
  }
  if (lease.validUntil !== undefined
    && Date.parse(now) >= Date.parse(lease.validUntil)) {
    throw new Error("Workflow schedule time lease is expired");
  }
}

function assertRenewalExtendsLease(
  stored: StoredWorkflowSchedule,
  next: WorkflowScheduleLease,
  now: string,
): void {
  const current = stored.definition.execution.lease;
  let extended = false;
  if (current.maximumRuns === undefined) {
    if (next.maximumRuns !== undefined) {
      throw new Error(
        "Workflow schedule renewal cannot add a tighter run bound",
      );
    }
  } else if (next.maximumRuns === undefined
    || next.maximumRuns > current.maximumRuns) {
    extended = true;
  } else if (next.maximumRuns < current.maximumRuns) {
    throw new Error(
      "Workflow schedule renewal cannot reduce its run lease",
    );
  }
  if (current.validUntil === undefined) {
    if (next.validUntil !== undefined) {
      throw new Error(
        "Workflow schedule renewal cannot add a tighter time bound",
      );
    }
  } else if (next.validUntil === undefined
    || Date.parse(next.validUntil) > Date.parse(current.validUntil)) {
    extended = true;
  } else if (Date.parse(next.validUntil)
    < Date.parse(current.validUntil)) {
    throw new Error(
      "Workflow schedule renewal cannot reduce its time lease",
    );
  }
  if (!extended) {
    throw new Error("Workflow schedule renewal must extend its lease");
  }
  assertLeasePermitsAnotherRun(
    next,
    stored.state.launchedRuns,
    now,
  );
}

async function assertWorkflowScheduleContextProjectPath(
  cwd: string,
  expectedRoot: string,
): Promise<void> {
  const contextRoot = await fs.promises.realpath(projectRoot(cwd));
  if (contextRoot !== expectedRoot) {
    throw new Error("Workflow schedule belongs to another project");
  }
}

function defaultInbox(
  store: WorkflowScheduleStore,
  catalog: WorkflowRunCatalog,
  now: () => Date,
): WorkflowScheduleInboxService | undefined {
  const agentDir = path.dirname(path.dirname(store.root));
  if (store.root !== workflowScheduleRoot(agentDir)) {
    return undefined;
  }
  if (catalog.root !== workflowRunRoot(agentDir)) {
    return undefined;
  }
  return new WorkflowScheduleInboxService({
    root: workflowScheduleInboxRoot(agentDir),
    catalog,
    schedules: store,
    now,
  });
}

async function currentProjectRoot(cwd: string): Promise<string> {
  return await fs.promises.realpath(projectRoot(cwd));
}

async function bindWorkflowScheduleProject(
  cwdInput: string,
  projectTrusted: boolean,
): Promise<WorkflowScheduleProjectBinding> {
  if (typeof projectTrusted !== "boolean") {
    throw new TypeError("Invalid workflow schedule project trust");
  }
  const requestedRoot = projectRoot(cwdInput);
  const [root, cwd] = await Promise.all([
    fs.promises.realpath(requestedRoot),
    fs.promises.realpath(cwdInput),
  ]);
  const [rootStat, cwdStat] = await Promise.all([
    fs.promises.stat(root, { bigint: true }),
    fs.promises.stat(cwd, { bigint: true }),
  ]);
  if (!rootStat.isDirectory() || !cwdStat.isDirectory()) {
    throw new Error("Workflow schedule project paths must be directories");
  }
  const relative = path.relative(root, cwd);
  if (relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) {
    throw new Error("Workflow schedule cwd escapes its project root");
  }
  return normalizeWorkflowScheduleProjectBinding({
    root,
    cwd: relative || ".",
    device: rootStat.dev.toString(),
    inode: rootStat.ino.toString(),
    projectTrusted,
  });
}

function launchChoices(
  ctx: ExtensionContext,
  thinking: AgentThinkingLevel,
): ScheduleLaunchChoices {
  const availableModels = availableModelIds(ctx);
  const availableModelSnapshots = Object.fromEntries(
    ctx.modelRegistry.getAvailable().map(model => [
      `${model.provider}/${model.id}`,
      snapshotAgentResourceModel(model),
    ]),
  );
  const selected = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const defaultModel = selected ?? availableModels[0];
  return Object.freeze({
    availableModels: Object.freeze(availableModels),
    availableModelSnapshots: Object.freeze(availableModelSnapshots),
    agentDir: getAgentDir(),
    ...(defaultModel ? { defaultModel } : {}),
    thinking,
  });
}

function availableModelIds(ctx: ExtensionContext): readonly string[] {
  return Object.freeze([...new Set(ctx.modelRegistry.getAvailable()
    .map(model => `${model.provider}/${model.id}`))].sort());
}

function contextSessionId(ctx: ExtensionContext): string {
  const id = ctx.sessionManager.getSessionId()
    ?? ctx.sessionManager.getHeader()?.id;
  if (typeof id !== "string"
    || id.length === 0
    || id.length > 512
    || /[\u0000-\u001f\u007f]/u.test(id)) {
    throw new Error(
      "Workflow schedule preparation requires an identified primary session",
    );
  }
  return id;
}

function currentIso(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Invalid workflow schedule clock");
  }
  return value.toISOString();
}
