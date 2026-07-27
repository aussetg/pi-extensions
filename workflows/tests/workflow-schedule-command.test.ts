import { describe, expect, it, vi } from "vitest";
import {
  routeWorkflowScheduleCommand,
  type WorkflowScheduleCommandService,
} from "../src/commands/schedule-command.js";
import {
  parseScheduleCommand,
} from "../src/commands/schedule-command-parser.js";

const SCHEDULE_ID =
  "schedule_0123456789abcdef0123456789abcdef" as const;
const CHALLENGE = `sha256:${"a".repeat(64)}`;

describe("workflow schedule command", () => {
  it("parses explicit calendar, lease, and replacement authority", () => {
    expect(parseScheduleCommand(
      "create nightly user:fixture "
      + "--calendar \"*-*-* 09:00:00 UTC\" --timezone UTC "
      + "--args '{\"value\":\"scheduled\"}' --catch-up none "
      + "--max-runs 30 --valid-until 2028-01-01T00:00:00.000Z",
    )).toEqual({
      action: "create",
      name: "nightly",
      workflow: "user:fixture",
      args: { value: "scheduled" },
      calendar: {
        onCalendar: "*-*-* 09:00:00 UTC",
        timezone: "UTC",
        catchUp: "none",
      },
      lease: {
        maximumRuns: 30,
        validUntil: "2028-01-01T00:00:00.000Z",
      },
    });
    expect(parseScheduleCommand(
      `confirm replace ${CHALLENGE}`,
    )).toEqual({
      action: "confirm",
      kind: "replace",
      challengeHash: CHALLENGE,
    });
    expect(() => parseScheduleCommand(
      "create nightly user:fixture --calendar daily --timezone UTC",
    )).toThrow(/finite|--max-runs|--valid-until/iu);
    expect(() => parseScheduleCommand(
      "confirm create not-a-hash",
    )).toThrow(/challenge hash/iu);
    expect(parseScheduleCommand("inbox --all")).toEqual({
      action: "inbox",
      operation: "list",
      includeSeen: true,
    });
    expect(parseScheduleCommand("inbox ack all")).toEqual({
      action: "inbox",
      operation: "ack",
      reference: "all",
    });
    expect(parseScheduleCommand("doctor")).toEqual({
      action: "doctor",
    });
    expect(() => parseScheduleCommand("doctor now"))
      .toThrow(/schedule doctor/iu);
  });

  it("shows and commits exact authority in TUI mode", async () => {
    const schedules = service();
    const ctx = context("tui", true);
    const command = parseScheduleCommand(
      "create nightly user:fixture "
      + "--calendar \"*-*-* 09:00:00 UTC\" --timezone UTC "
      + "--args '{\"value\":\"scheduled\"}' --max-runs 30",
    );

    const result = await routeWorkflowScheduleCommand(
      command,
      schedules,
      ctx,
    );

    expect(ctx.ui.confirm).toHaveBeenCalledOnce();
    expect(ctx.ui.confirm.mock.calls[0]![1]).toContain(CHALLENGE);
    expect(ctx.ui.confirm.mock.calls[0]![1]).toContain("scheduled");
    expect(schedules.prepareCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        creator: {
          authority: "user",
          actor: expect.stringMatching(/^user:uid:/u),
        },
      }),
      ctx,
    );
    expect(schedules.confirmCreate).toHaveBeenCalledWith(
      CHALLENGE,
      ctx,
    );
    expect(result).toMatchObject({
      kind: "schedule-create",
      ok: true,
      data: {
        state: {
          scheduleId: SCHEDULE_ID,
          status: "paused",
        },
      },
    });
  });

  it("uses an explicit second command outside TUI mode", async () => {
    const schedules = service();
    const ctx = context("rpc", true);
    const prepared = await routeWorkflowScheduleCommand(
      parseScheduleCommand(
        "create nightly user:fixture "
        + "--calendar \"*-*-* 09:00:00 UTC\" --timezone UTC "
        + "--max-runs 30",
      ),
      schedules,
      ctx,
    );

    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    expect(schedules.confirmCreate).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({
      kind: "schedule-create-challenge",
      challenge: {
        action: "create",
        scheduleId: SCHEDULE_ID,
        challengeHash: CHALLENGE,
      },
    });
    expect(schedules.prepareCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        creator: {
          authority: "rpc",
          actor: expect.stringMatching(/^rpc:uid:/u),
        },
      }),
      ctx,
    );

    const confirmed = await routeWorkflowScheduleCommand(
      parseScheduleCommand(`confirm create ${CHALLENGE}`),
      schedules,
      ctx,
    );
    expect(schedules.confirmCreate).toHaveBeenCalledWith(CHALLENGE, ctx);
    expect(confirmed.kind).toBe("schedule-create");
  });

  it("routes project-scoped inspection and lifecycle controls", async () => {
    const schedules = service();
    const ctx = context("tui", true);

    expect(await routeWorkflowScheduleCommand(
      { action: "list" },
      schedules,
      ctx,
    )).toMatchObject({
      kind: "schedule-list",
      message: expect.stringContaining("nightly"),
    });
    await routeWorkflowScheduleCommand(
      { action: "inspect", reference: "0123" },
      schedules,
      ctx,
    );
    for (const action of ["pause", "resume", "unblock"] as const) {
      await routeWorkflowScheduleCommand(
        { action, reference: "0123" },
        schedules,
        ctx,
      );
      expect(schedules[action]).toHaveBeenCalledWith("0123", ctx);
    }
    const run = await routeWorkflowScheduleCommand(
      { action: "run-now", reference: "0123" },
      schedules,
      ctx,
    );
    expect(run).toMatchObject({
      kind: "schedule-run-now",
      data: {
        run: {
          runId: "flow_0123456789abcdef0123456789abcdef",
          status: "queued",
        },
      },
    });
    expect(await routeWorkflowScheduleCommand(
      { action: "doctor" },
      schedules,
      ctx,
    )).toMatchObject({
      kind: "schedule-doctor",
      message: expect.stringContaining("systemd-user-manager"),
      data: {
        status: "warning",
        counts: { ok: 1, warning: 1, error: 0 },
      },
    });
    expect(schedules.doctor).toHaveBeenCalledWith(ctx);
  });

  it("does not delete when exact TUI confirmation is declined", async () => {
    const schedules = service();
    const ctx = context("tui", false);

    const result = await routeWorkflowScheduleCommand(
      { action: "delete", reference: "0123" },
      schedules,
      ctx,
    );

    expect(schedules.prepareDelete).toHaveBeenCalledWith("0123", ctx);
    expect(schedules.confirmDelete).not.toHaveBeenCalled();
    expect(result.kind).toBe("schedule-delete-cancelled");
  });

  it("lists and acknowledges the project schedule inbox", async () => {
    const schedules = service();
    const ctx = context("tui", true);
    const listed = await routeWorkflowScheduleCommand({
      action: "inbox",
      operation: "list",
      includeSeen: false,
    }, schedules, ctx);
    expect(listed).toMatchObject({
      kind: "schedule-inbox-list",
      data: {
        counts: { unread: 1 },
        items: [{
          attentionId: `attention_${"e".repeat(64)}`,
          kind: "run-completed",
        }],
      },
    });
    const acknowledged = await routeWorkflowScheduleCommand({
      action: "inbox",
      operation: "ack",
      reference: "all",
    }, schedules, ctx);
    expect(acknowledged).toMatchObject({
      kind: "schedule-inbox-ack",
      data: { changed: 1 },
    });
    expect(ctx.ui.setStatus).toHaveBeenCalled();
  });
});

function service(): WorkflowScheduleCommandService & Record<string, any> {
  const stored = storedSchedule();
  const prepared = preparedSchedule();
  return {
    registry: { list: () => [] },
    doctor: vi.fn(async () => ({
      generatedAt: "2027-01-01T00:00:00.000Z",
      projectRoot: "/project",
      status: "warning",
      counts: { ok: 1, warning: 1, error: 0 },
      host: [{
        id: "systemd-user-manager",
        status: "ok",
        summary: "systemd user manager is running",
      }, {
        id: "linger",
        status: "warning",
        summary: "User lingering is disabled",
      }],
      schedules: [],
    })),
    list: vi.fn(async () => [{
      scheduleId: SCHEDULE_ID,
      paths: {},
      state: stored.state,
      definition: stored.definition,
    }]),
    inspect: vi.fn(async () => stored),
    listInbox: vi.fn(async () => [{
      attentionId: `attention_${"e".repeat(64)}`,
      formatVersion: 1,
      projectRoot: "/project",
      kind: "run-completed",
      scheduleId: SCHEDULE_ID,
      definitionHash: `sha256:${"b".repeat(64)}`,
      occurrenceId:
        "occurrence_0123456789abcdef0123456789abcdef",
      runId: "flow_0123456789abcdef0123456789abcdef",
      workflowId: "user:fixture",
      workflowName: "fixture",
      summary: "Scheduled workflow fixture ended completed",
      details: { status: "completed" },
      sourceAt: "2027-01-01T00:00:00.000Z",
    }]),
    inspectInbox: vi.fn(async () => ({
      attentionId: `attention_${"e".repeat(64)}`,
    })),
    acknowledgeInbox: vi.fn(async () => 1),
    clearInbox: vi.fn(async () => 1),
    inboxCounts: vi.fn(async () => ({
      unread: 1,
      seen: 0,
      cleared: 0,
    })),
    prepareCreate: vi.fn(async () => prepared),
    confirmCreate: vi.fn(async () => stored),
    pause: vi.fn(async () => stored),
    resume: vi.fn(async () => stored),
    unblock: vi.fn(async () => stored),
    prepareReplace: vi.fn(async () => ({
      ...prepared,
      action: "replace",
      challenge: {
        action: "replace",
        scheduleId: SCHEDULE_ID,
        currentDefinitionHash: `sha256:${"b".repeat(64)}`,
        replacementDefinitionHash: `sha256:${"c".repeat(64)}`,
        currentStateRevision: 1,
        reviewHash: `sha256:${"d".repeat(64)}`,
        nextElapses: ["2027-01-01T00:00:00.000Z"],
        challengeHash: CHALLENGE,
      },
    })),
    confirmReplace: vi.fn(async () => stored),
    prepareRenew: vi.fn(async () => ({
      ...prepared,
      action: "renew",
      challenge: {
        action: "renew",
        scheduleId: SCHEDULE_ID,
        currentDefinitionHash: `sha256:${"b".repeat(64)}`,
        replacementDefinitionHash: `sha256:${"c".repeat(64)}`,
        currentStateRevision: 1,
        reviewHash: `sha256:${"d".repeat(64)}`,
        nextElapses: ["2027-01-01T00:00:00.000Z"],
        challengeHash: CHALLENGE,
      },
    })),
    confirmRenew: vi.fn(async () => stored),
    prepareDelete: vi.fn(async () => ({
      challenge: {
        action: "delete",
        scheduleId: SCHEDULE_ID,
        definitionHash: `sha256:${"b".repeat(64)}`,
        stateRevision: 1,
        stateStatus: "paused",
        launchedRuns: 0,
        challengeHash: CHALLENGE,
      },
      expiresAt: "2027-01-01T00:05:00.000Z",
    })),
    confirmDelete: vi.fn(async () => undefined),
    runNow: vi.fn(async () => ({
      state: stored.state,
      occurrence: {
        occurrenceId:
          "occurrence_0123456789abcdef0123456789abcdef",
        scheduleId: SCHEDULE_ID,
        definitionHash: `sha256:${"b".repeat(64)}`,
        revision: 1,
        trigger: {
          kind: "manual",
          triggeredAt: "2027-01-01T00:00:00.000Z",
        },
        status: "launched",
        runId: "flow_0123456789abcdef0123456789abcdef",
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      },
      run: {
        runId: "flow_0123456789abcdef0123456789abcdef",
        status: "queued",
        workflow: { id: "user:fixture" },
        createdAt: "2027-01-01T00:00:00.000Z",
      },
    })),
  } as unknown as WorkflowScheduleCommandService & Record<string, any>;
}

function preparedSchedule(): any {
  return {
    definition: storedSchedule().definition,
    template: {},
    review: {
      scheduleId: SCHEDULE_ID,
      workflow: {
        id: "user:fixture",
        input: { value: "scheduled" },
      },
      reviewHash: `sha256:${"d".repeat(64)}`,
    },
    challenge: {
      action: "create",
      scheduleId: SCHEDULE_ID,
      definitionHash: `sha256:${"b".repeat(64)}`,
      reviewHash: `sha256:${"d".repeat(64)}`,
      nextElapses: ["2027-01-01T00:00:00.000Z"],
      challengeHash: CHALLENGE,
    },
    expiresAt: "2027-01-01T00:05:00.000Z",
  };
}

function storedSchedule(): any {
  return {
    paths: {},
    state: {
      scheduleId: SCHEDULE_ID,
      definitionHash: `sha256:${"b".repeat(64)}`,
      revision: 1,
      status: "paused",
      launchedRuns: 0,
      consecutiveFailures: 0,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    },
    definition: {
      scheduleId: SCHEDULE_ID,
      definitionHash: `sha256:${"b".repeat(64)}`,
      name: "nightly",
      template: { workflowId: "user:fixture" },
      project: { root: "/project", cwd: "." },
      calendar: {
        onCalendar: "*-*-* 09:00:00 UTC",
        timezone: "UTC",
        catchUp: "once",
      },
      execution: {
        overlap: "skip",
        minimumSpacingMs: 900_000,
        maximumConsecutiveFailures: 3,
        lease: { maximumRuns: 30 },
      },
      safety: {},
    },
    template: {},
    definitions: [],
  };
}

function context(
  mode: "tui" | "rpc",
  confirmation: boolean,
): any {
  return {
    mode,
    cwd: "/project",
    ui: {
      confirm: vi.fn(async () => confirmation),
      notify: vi.fn(),
      setStatus: vi.fn(),
    },
  };
}
