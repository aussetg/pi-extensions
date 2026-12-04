import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerFlowCommand } from "./commands/flow-command.js";
import {
  registerWorkflowScheduleCommand,
} from "./commands/schedule-command.js";
import { registerWorkflowAliasCommand } from "./commands/workflow-alias-command.js";
import { WorkflowDraftService } from "./drafts/service.js";
import { MeasurementProfileRegistry } from "./measurements/profiles.js";
import { projectRoot } from "./persistence/paths.js";
import { WorkflowRegistry } from "./registry/structured-workflows.js";
import { WorkflowCoordinatorService } from "./runtime/coordinator-service.js";
import { WorkflowNamedService } from "./runtime/named-workflow-service.js";
import {
  HostWorkflowScheduleReadinessProbe,
} from "./schedules/readiness-probe.js";
import { WorkflowScheduleService } from "./schedules/service.js";
import {
  SystemdWorkflowScheduleCalendarInspector,
} from "./systemd/schedule-calendar.js";
import { registerWorkflowNamedTool } from "./tool/named-workflow.js";
import { registerWorkflowDraftTool } from "./tool/workflow-draft.js";
import { FlowUiController } from "./ui/flow-ui-controller.js";
import { stableHash } from "./utils/hashes.js";

const MODEL_BUILTINS = ["execute-plan", "goal", "optimize", "package-audit", "research"] as const;

/** Thin primary-session registration and client wiring. Run ownership stays in systemd. */
export async function createWorkflowExtension(
  pi: ExtensionAPI,
  initialContext?: ExtensionContext,
): Promise<void> {
  const registry = new WorkflowRegistry();

  const ui = new FlowUiController();
  const launcher = new WorkflowCoordinatorService();
  const workflows = new WorkflowNamedService(pi, { registry, coordinator: launcher });
  const schedules = new WorkflowScheduleService(pi, {
    registry,
    coordinator: launcher,
    calendarInspector: new SystemdWorkflowScheduleCalendarInspector(),
    readinessProbe: new HostWorkflowScheduleReadinessProbe(),
  });
  const drafts = new WorkflowDraftService(pi, {
    executorDescriptor: workflows.agentExecutorDescriptor,
  });
  workflows.subscribeAmbientRun(run => ui.updateRunCandidate(run));

  registerWorkflowDraftTool(pi, drafts);
  registerFlowCommand(pi, { workflows, drafts });
  registerWorkflowAliasCommand(pi, "goal", "builtin:goal", workflows);
  registerWorkflowAliasCommand(
    pi,
    "execute-plan",
    "builtin:execute-plan",
    workflows,
  );
  registerWorkflowScheduleCommand(pi, schedules);

  let toolCatalogHash: string | undefined;
  let toolCatalogGeneration = 0;
  workflows.subscribeDefinitions(async ctx => {
    const generation = ++toolCatalogGeneration;
    const measurements = new MeasurementProfileRegistry();
    await measurements.refresh(ctx.cwd, { includeProject: ctx.isProjectTrusted() });
    if (generation !== toolCatalogGeneration) return;
    const options = { definitions: registry.list(), measurementProfiles: measurements.list() };
    const hash = stableHash({
      definitions: options.definitions.map(ref => [ref.id, ref.definitionHash, ref.policy.hash, ref.exposure]),
      measurements: options.measurementProfiles.map(profile => [profile.id, profile.hash]),
    });
    if (hash === toolCatalogHash) return;
    registerWorkflowNamedTool(pi, workflows, options, ui);
    toolCatalogHash = hash;
  });
  let inboxPoll: NodeJS.Timeout | undefined;
  let inboxUnread = 0;
  let inboxGeneration = 0;
  const stopInboxPresentation = (ctx?: ExtensionContext): void => {
    inboxGeneration++;
    if (inboxPoll) clearInterval(inboxPoll);
    inboxPoll = undefined;
    inboxUnread = 0;
    if (ctx?.hasUI) {
      ctx.ui.setStatus("workflow-schedule-inbox", undefined);
    }
  };
  const presentInbox = async (
    ctx: ExtensionContext,
    announce: boolean,
  ): Promise<void> => {
    if (!ctx.hasUI) return;
    const counts = await schedules.inboxCounts(ctx);
    ctx.ui.setStatus(
      "workflow-schedule-inbox",
      counts.unread > 0 ? `schedule inbox: ${counts.unread}` : undefined,
    );
    if (counts.unread > 0 && (announce || counts.unread > inboxUnread)) {
      ctx.ui.notify(
        `${counts.unread} unread scheduled workflow item(s); use /schedule inbox`,
        "warning",
      );
    }
    inboxUnread = counts.unread;
  };
  const startInboxPresentation = async (
    ctx: ExtensionContext,
  ): Promise<void> => {
    stopInboxPresentation();
    const generation = inboxGeneration;
    try {
      const report = await schedules.refreshInbox(ctx);
      if (report.failures.length > 0 && ctx.hasUI) {
        ctx.ui.notify(
          `${report.failures.length} scheduled workflow inbox source(s) could not be reconciled`,
          "warning",
        );
      }
      await presentInbox(ctx, true);
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Scheduled workflow inbox unavailable: ${
            error instanceof Error ? error.message : String(error)
          }`,
          "error",
        );
      }
    }
    if (!ctx.hasUI || generation !== inboxGeneration) return;
    let polling = false;
    inboxPoll = setInterval(() => {
      if (generation !== inboxGeneration || polling) return;
      polling = true;
      // Sealed coordinators intentionally have no host-inbox authority.
      // This host-side owner derives attention from durable run evidence.
      void schedules.refreshInbox(ctx).then(() => {
        if (generation === inboxGeneration) return presentInbox(ctx, false);
      })
        .catch(() => undefined)
        .finally(() => {
          polling = false;
        });
    }, 2_000);
    inboxPoll.unref?.();
  };
  const startedContexts = new WeakSet<object>();
  const startSession = async (ctx: ExtensionContext): Promise<void> => {
    if (startedContexts.has(ctx)) return;
    startedContexts.add(ctx);
    workflows.bindContext(ctx);
    ui.bind(ctx, { sessionId: sessionId(ctx), projectId: projectRoot(ctx.cwd) });
    await workflows.refreshDefinitions(ctx);
    assertDefinitionGate(registry);
    await workflows.restoreAsyncNotifications(ctx);
    await startInboxPresentation(ctx);
  };
  pi.on("session_start", async (_event, ctx) => { await startSession(ctx); });
  pi.on("before_agent_start", async (_event, ctx) => {
    await workflows.refreshDefinitions(ctx);
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    workflows.bindContext(ctx);
    ui.bind(ctx, { sessionId: sessionId(ctx), projectId: projectRoot(ctx.cwd) });
    await workflows.refreshDefinitions(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => {
    await workflows.restoreAsyncNotifications(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // This drops only local polling/rendering state. It never stops a unit.
    workflows.detachContext();
    stopInboxPresentation(ctx);
    ui.clear(ctx);
  });

  if (initialContext) await startSession(initialContext);
}

export function assertDefinitionGate(registry: WorkflowRegistry): void {
  const builtins = registry.list().filter((ref) => ref.namespace === "builtin");
  const visible = builtins.filter((ref) => ref.exposure === "model").map((ref) => ref.name).sort();
  if (visible.length !== MODEL_BUILTINS.length || visible.some((name, index) => name !== MODEL_BUILTINS[index])) {
    const invalid = registry.listInvalid().filter(entry => entry.namespace === "builtin");
    throw new Error(
      `Named workflow gate failed: expected model-visible built-ins ${MODEL_BUILTINS.join(", ")}; `
      + `found ${visible.join(", ") || "none"}`
      + (invalid.length ? `; ${invalid.map(entry => entry.error).join("; ")}` : ""),
    );
  }
  const invalid = registry.listInvalid().find((entry) => entry.namespace === "builtin");
  if (invalid) throw new Error(`Named workflow gate failed: ${invalid.error}`);
}

function sessionId(ctx: ExtensionContext): string | undefined {
  return ctx.sessionManager.getSessionId() ?? ctx.sessionManager.getHeader()?.id;
}
