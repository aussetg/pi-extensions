import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowScheduleAttention,
} from "../inbox/types.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import type { WorkflowRegistry } from "../registry/structured-workflows.js";
import type {
  PreparedWorkflowScheduleCreation,
  PreparedWorkflowScheduleDeletion,
  PreparedWorkflowScheduleReplacement,
  WorkflowScheduleService,
} from "../schedules/service.js";
import type {
  WorkflowScheduleDoctorCheck,
  WorkflowScheduleDoctorReport,
} from "../schedules/doctor.js";
import type {
  StoredWorkflowSchedule,
  WorkflowScheduleCatalogEntry,
} from "../schedules/store.js";
import type { WorkflowScheduleCreator } from "../schedules/types.js";
import type { JsonObject, JsonValue } from "../types.js";
import {
  renderWorkflowScheduleAuthorityConfirmation,
  renderWorkflowScheduleDeletionConfirmation,
} from "../ui/schedule-confirmations.js";
import {
  createScheduleEnvelope,
  scheduleEnvelopeJson,
  SCHEDULE_PROTOCOL_MAX_BYTES,
  type ScheduleChallengeProjection,
  type ScheduleProtocolEnvelope,
} from "../ui/schedule-protocol.js";
import { createScheduleArgumentCompletions } from "./schedule-autocomplete.js";
import {
  parseScheduleCommand,
  scheduleHelpText,
  type ScheduleCommand,
} from "./schedule-command-parser.js";

export type WorkflowScheduleCommandService = Pick<
  WorkflowScheduleService,
  | "list"
  | "inspect"
  | "listInbox"
  | "inspectInbox"
  | "acknowledgeInbox"
  | "clearInbox"
  | "inboxCounts"
  | "doctor"
  | "prepareCreate"
  | "confirmCreate"
  | "pause"
  | "resume"
  | "unblock"
  | "prepareReplace"
  | "confirmReplace"
  | "prepareRenew"
  | "confirmRenew"
  | "prepareDelete"
  | "confirmDelete"
  | "runNow"
> & {
  readonly registry: WorkflowRegistry;
};

export function registerWorkflowScheduleCommand(
  pi: ExtensionAPI,
  schedules: WorkflowScheduleCommandService,
): void {
  pi.registerCommand("schedule", {
    description:
      "Create, review, inspect, and control durable workflow schedules",
    getArgumentCompletions:
      createScheduleArgumentCompletions(schedules.registry),
    handler: async (args, ctx) => {
      let result: ScheduleProtocolEnvelope;
      try {
        result = await routeWorkflowScheduleCommand(
          parseScheduleCommand(args),
          schedules,
          ctx,
        );
      } catch (error) {
        const message = safeError(error);
        result = createScheduleEnvelope({
          kind: "schedule-error",
          ok: false,
          message,
          error: {
            name: error instanceof Error
              ? error.name.slice(0, 128)
              : "Error",
            message,
          },
        });
      }
      emitScheduleEnvelope(ctx, result);
    },
  });
}

export async function routeWorkflowScheduleCommand(
  command: ScheduleCommand,
  schedules: WorkflowScheduleCommandService,
  ctx: ExtensionCommandContext,
): Promise<ScheduleProtocolEnvelope> {
  switch (command.action) {
    case "help":
      return envelope("schedule-help", scheduleHelpText());
    case "list": {
      const entries = (await schedules.list(ctx)).slice(0, 200);
      return envelope(
        "schedule-list",
        listMessage(entries),
        entries.map(catalogProjection),
      );
    }
    case "doctor": {
      const report = await schedules.doctor(ctx);
      return envelope(
        "schedule-doctor",
        doctorMessage(report),
        report,
      );
    }
    case "inbox": {
      if (command.operation === "list") {
        const items = await schedules.listInbox(ctx, {
          includeSeen: command.includeSeen,
          limit: 100,
        });
        const counts = await schedules.inboxCounts(ctx);
        updateInboxStatus(ctx, counts.unread);
        return envelope(
          "schedule-inbox-list",
          inboxListMessage(items, counts.unread),
          {
            counts,
            items: items.map(inboxListProjection),
          },
        );
      }
      if (command.operation === "inspect") {
        const item = await schedules.inspectInbox(
          command.reference,
          ctx,
        );
        const counts = await schedules.inboxCounts(ctx);
        updateInboxStatus(ctx, counts.unread);
        return envelope(
          "schedule-inbox-inspect",
          inboxItemMessage(item),
          item,
        );
      }
      const changed = command.operation === "ack"
        ? await schedules.acknowledgeInbox(command.reference, ctx)
        : await schedules.clearInbox(command.reference, ctx);
      const counts = await schedules.inboxCounts(ctx);
      updateInboxStatus(ctx, counts.unread);
      return envelope(
        `schedule-inbox-${command.operation}`,
        `${
          command.operation === "ack" ? "Acknowledged" : "Cleared"
        } ${changed} workflow schedule inbox item(s)`,
        { changed, counts },
      );
    }
    case "inspect": {
      const stored = await schedules.inspect(command.reference, ctx);
      return storedEnvelope(
        "schedule-inspect",
        scheduleMessage(stored),
        stored,
      );
    }
    case "create": {
      const prepared = await schedules.prepareCreate({
        name: command.name,
        workflow: command.workflow,
        args: command.args,
        creator: creator(ctx),
        calendar: command.calendar,
        lease: command.lease,
        ...(command.safety ? { safety: command.safety } : {}),
      }, ctx);
      return await completePreparedAuthority(
        prepared,
        "create",
        schedules,
        ctx,
      );
    }
    case "replace": {
      const prepared = await schedules.prepareReplace(
        command.reference,
        {
          name: command.name,
          workflow: command.workflow,
          args: command.args,
          creator: creator(ctx),
          calendar: command.calendar,
          lease: command.lease,
          ...(command.safety ? { safety: command.safety } : {}),
        },
        ctx,
      );
      return await completePreparedAuthority(
        prepared,
        "replace",
        schedules,
        ctx,
      );
    }
    case "renew": {
      const prepared = await schedules.prepareRenew(
        command.reference,
        {
          creator: creator(ctx),
          lease: command.lease,
        },
        ctx,
      );
      return await completePreparedAuthority(
        prepared,
        "renew",
        schedules,
        ctx,
      );
    }
    case "delete": {
      const prepared = await schedules.prepareDelete(
        command.reference,
        ctx,
      );
      return await completePreparedDeletion(prepared, schedules, ctx);
    }
    case "confirm":
      return await confirmChallenge(command, schedules, ctx);
    case "pause":
    case "resume":
    case "unblock": {
      const stored = await schedules[command.action](
        command.reference,
        ctx,
      );
      return storedEnvelope(
        `schedule-${command.action}`,
        scheduleMessage(stored),
        stored,
      );
    }
    case "run-now": {
      const result = await schedules.runNow(command.reference, ctx);
      return envelope(
        "schedule-run-now",
        result.run
          ? `${result.state.scheduleId} launched ${result.run.runId}`
          : `${result.state.scheduleId} did not launch a run`,
        {
          state: result.state,
          occurrence: result.occurrence,
          ...(result.run
            ? {
                run: {
                  runId: result.run.runId,
                  status: result.run.status,
                  workflowId: result.run.workflow.id,
                  createdAt: result.run.createdAt,
                },
              }
            : {}),
        },
      );
    }
  }
}

function creator(ctx: ExtensionCommandContext): WorkflowScheduleCreator {
  const authority = ctx.mode === "rpc" ? "rpc" : "user";
  const uid = typeof process.getuid === "function"
    ? process.getuid()
    : "unknown";
  return {
    authority,
    actor: `${authority}:uid:${uid}`,
  };
}

async function completePreparedAuthority(
  prepared:
    | PreparedWorkflowScheduleCreation
    | PreparedWorkflowScheduleReplacement,
  action: "create" | "replace" | "renew",
  schedules: WorkflowScheduleCommandService,
  ctx: ExtensionCommandContext,
): Promise<ScheduleProtocolEnvelope> {
  if (ctx.mode !== "tui") {
    return challengeEnvelope(
      `schedule-${action}-challenge`,
      `${action} requires /schedule confirm ${action} ${
        prepared.challenge.challengeHash
      }`,
      action,
      prepared,
      preparedProjection(prepared),
    );
  }
  const confirmed = await ctx.ui.confirm(
    action === "create"
      ? "Create this exact paused workflow schedule?"
      : `${action === "replace" ? "Replace" : "Renew"} this exact workflow schedule?`,
    renderWorkflowScheduleAuthorityConfirmation(prepared),
  );
  if (!confirmed) {
    return envelope(
      `schedule-${action}-cancelled`,
      `Workflow schedule ${action} cancelled`,
    );
  }
  const stored = action === "create"
    ? await schedules.confirmCreate(
        prepared.challenge.challengeHash,
        ctx,
      )
    : action === "replace"
      ? await schedules.confirmReplace(
          prepared.challenge.challengeHash,
          ctx,
        )
      : await schedules.confirmRenew(
          prepared.challenge.challengeHash,
          ctx,
        );
  return storedEnvelope(
    `schedule-${action}`,
    scheduleMessage(stored),
    stored,
  );
}

async function completePreparedDeletion(
  prepared: PreparedWorkflowScheduleDeletion,
  schedules: WorkflowScheduleCommandService,
  ctx: ExtensionCommandContext,
): Promise<ScheduleProtocolEnvelope> {
  if (ctx.mode !== "tui") {
    return challengeEnvelope(
      "schedule-delete-challenge",
      `delete requires /schedule confirm delete ${
        prepared.challenge.challengeHash
      }`,
      "delete",
      prepared,
      {
        challenge: prepared.challenge,
        expiresAt: prepared.expiresAt,
      } as unknown as JsonObject,
    );
  }
  const confirmed = await ctx.ui.confirm(
    "Delete this exact workflow schedule?",
    renderWorkflowScheduleDeletionConfirmation(prepared),
  );
  if (!confirmed) {
    return envelope(
      "schedule-delete-cancelled",
      "Workflow schedule deletion cancelled",
    );
  }
  await schedules.confirmDelete(
    prepared.challenge.challengeHash,
    ctx,
  );
  return envelope(
    "schedule-delete",
    `Deleted workflow schedule ${prepared.challenge.scheduleId}`,
  );
}

async function confirmChallenge(
  command: Extract<ScheduleCommand, { action: "confirm" }>,
  schedules: WorkflowScheduleCommandService,
  ctx: ExtensionCommandContext,
): Promise<ScheduleProtocolEnvelope> {
  if (command.kind === "delete") {
    await schedules.confirmDelete(command.challengeHash, ctx);
    return envelope(
      "schedule-delete",
      "Deleted the exactly challenged workflow schedule",
    );
  }
  const stored = command.kind === "create"
    ? await schedules.confirmCreate(command.challengeHash, ctx)
    : command.kind === "replace"
      ? await schedules.confirmReplace(command.challengeHash, ctx)
      : await schedules.confirmRenew(command.challengeHash, ctx);
  return storedEnvelope(
    `schedule-${command.kind}`,
    scheduleMessage(stored),
    stored,
  );
}

function preparedProjection(
  prepared:
    | PreparedWorkflowScheduleCreation
    | PreparedWorkflowScheduleReplacement,
): JsonObject {
  return {
    action: "action" in prepared ? prepared.action : "create",
    expiresAt: prepared.expiresAt,
    challenge: prepared.challenge,
    definition: prepared.definition,
    review: prepared.review,
  } as unknown as JsonObject;
}

function challengeEnvelope(
  kind: string,
  message: string,
  action: ScheduleChallengeProjection["action"],
  prepared:
    | PreparedWorkflowScheduleCreation
    | PreparedWorkflowScheduleReplacement
    | PreparedWorkflowScheduleDeletion,
  data: JsonObject,
): ScheduleProtocolEnvelope {
  const result = createScheduleEnvelope({
    kind,
    ok: true,
    message,
    challenge: {
      action,
      scheduleId: prepared.challenge.scheduleId,
      challengeHash: prepared.challenge.challengeHash,
      expiresAt: prepared.expiresAt,
    },
    data,
  });
  if (!result.data) {
    throw new Error(
      "Workflow schedule review is too large for exact command confirmation",
    );
  }
  return result;
}

function storedEnvelope(
  kind: string,
  message: string,
  stored: StoredWorkflowSchedule,
): ScheduleProtocolEnvelope {
  return envelope(kind, message, storedProjection(stored));
}

function storedProjection(stored: StoredWorkflowSchedule): JsonObject {
  return {
    state: stored.state,
    definition: stored.definition,
    definitions: stored.definitions,
  } as unknown as JsonObject;
}

function catalogProjection(
  entry: WorkflowScheduleCatalogEntry,
): JsonObject {
  return {
    scheduleId: entry.scheduleId,
    ...(entry.state ? { state: entry.state } : {}),
    ...(entry.definition
      ? {
          name: entry.definition.name,
          workflowId: entry.definition.template.workflowId,
          calendar: entry.definition.calendar,
          lease: entry.definition.execution.lease,
        }
      : {}),
    ...(entry.error ? { error: entry.error } : {}),
  } as unknown as JsonObject;
}

function listMessage(
  entries: readonly WorkflowScheduleCatalogEntry[],
): string {
  if (entries.length === 0) return "No workflow schedules in this project";
  return entries.map(entry => {
    const short = entry.scheduleId.slice(
      "schedule_".length,
      "schedule_".length + 8,
    );
    return entry.state && entry.definition
      ? `${short} · ${entry.definition.name} · ${entry.state.status} · ${
        entry.definition.calendar.onCalendar
      }`
      : `${short} · unavailable`;
  }).join("\n");
}

function doctorMessage(report: WorkflowScheduleDoctorReport): string {
  const lines = [
    `Workflow schedule doctor: ${report.status} · ${
      report.counts.error
    } error · ${report.counts.warning} warning · ${
      report.counts.ok
    } ok`,
    ...report.host.map(check =>
      `host · ${doctorCheckMessage(check)}`),
  ];
  for (const schedule of report.schedules) {
    const short = schedule.scheduleId.slice(
      "schedule_".length,
      "schedule_".length + 8,
    );
    for (const check of schedule.checks) {
      lines.push(
        `${short} · ${schedule.name} · ${doctorCheckMessage(check)}`,
      );
    }
  }
  return boundedWorkflowProjectionText(lines.join("\n"), 16 * 1024);
}

function doctorCheckMessage(check: WorkflowScheduleDoctorCheck): string {
  const marker = check.status === "ok"
    ? "ok"
    : check.status === "warning"
      ? "warning"
      : "error";
  return `${marker} · ${check.id} · ${check.summary}`;
}

function scheduleMessage(stored: StoredWorkflowSchedule): string {
  return `${stored.state.scheduleId} · ${stored.definition.name} · ${
    stored.state.status
  } · revision ${stored.state.revision}`;
}

function inboxListProjection(
  item: WorkflowScheduleAttention,
): JsonObject {
  return {
    attentionId: item.attentionId,
    kind: item.kind,
    scheduleId: item.scheduleId,
    ...(item.occurrenceId ? { occurrenceId: item.occurrenceId } : {}),
    ...(item.runId ? { runId: item.runId } : {}),
    ...(item.workflowId ? { workflowId: item.workflowId } : {}),
    summary: item.summary,
    sourceAt: item.sourceAt,
    ...(item.seenAt ? { seenAt: item.seenAt } : {}),
  };
}

function inboxListMessage(
  items: readonly WorkflowScheduleAttention[],
  unread: number,
): string {
  if (items.length === 0) {
    return unread === 0
      ? "Workflow schedule inbox is empty"
      : `${unread} unread workflow schedule inbox item(s)`;
  }
  return items.map(item =>
    `${item.attentionId.slice("attention_".length, 18)} · ${
      item.kind
    } · ${item.summary}`).join("\n");
}

function inboxItemMessage(item: WorkflowScheduleAttention): string {
  return `${item.attentionId} · ${item.kind} · ${item.summary}`;
}

function updateInboxStatus(
  ctx: ExtensionCommandContext,
  unread: number,
): void {
  ctx.ui.setStatus(
    "workflow-schedule-inbox",
    unread > 0 ? `schedule inbox: ${unread}` : undefined,
  );
}

function envelope(
  kind: string,
  message: string,
  data?: unknown,
): ScheduleProtocolEnvelope {
  return createScheduleEnvelope({
    kind,
    ok: true,
    message,
    ...(data !== undefined ? { data: data as JsonValue } : {}),
  });
}

export function emitScheduleEnvelope(
  ctx: ExtensionCommandContext,
  value: ScheduleProtocolEnvelope,
): void {
  if (ctx.mode === "rpc") {
    ctx.ui.notify(
      scheduleEnvelopeJson(value),
      value.ok ? "info" : "error",
    );
  } else if (ctx.mode === "json") {
    const line = JSON.stringify({ type: "schedule", data: value });
    console.log(
      Buffer.byteLength(line) <= SCHEDULE_PROTOCOL_MAX_BYTES
        ? line
        : scheduleEnvelopeJson(createScheduleEnvelope({
            kind: "schedule-error",
            ok: false,
            message: "Schedule output exceeded its bound",
          })),
    );
  } else if (ctx.mode === "print") {
    console.log(scheduleEnvelopeJson(value));
  } else {
    ctx.ui.notify(
      value.kind === "schedule-inspect" && value.data
        ? JSON.stringify(value.data, null, 2)
        : value.message,
      value.ok ? "info" : "error",
    );
  }
}

function safeError(error: unknown): string {
  return boundedWorkflowProjectionText(
    error instanceof Error ? error.message : String(error),
    2_048,
  );
}
