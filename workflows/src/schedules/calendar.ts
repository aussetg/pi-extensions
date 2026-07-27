import {
  normalizeWorkflowScheduleCalendar,
} from "./contracts.js";
import {
  WORKFLOW_SCHEDULE_LIMITS,
  type WorkflowScheduleCalendar,
} from "./types.js";

export interface WorkflowScheduleCalendarInspectOptions {
  after: string;
  limit: number;
}

export interface WorkflowScheduleCalendarInspection {
  calendar: WorkflowScheduleCalendar;
  nextElapses: readonly string[];
}

/**
 * Narrow port implemented by the systemd calendar adapter. Schedule
 * preparation depends on semantic validation, not directly on a subprocess.
 */
export interface WorkflowScheduleCalendarInspector {
  inspect(
    calendar: WorkflowScheduleCalendar,
    options: WorkflowScheduleCalendarInspectOptions,
  ): Promise<WorkflowScheduleCalendarInspection>;
}

export function normalizeWorkflowScheduleCalendarInspection(
  value: unknown,
  expected: WorkflowScheduleCalendar,
  options: WorkflowScheduleCalendarInspectOptions,
): WorkflowScheduleCalendarInspection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workflow schedule calendar inspection must be an object");
  }
  const record = value as Record<string, unknown>;
  assertExactKeys(record, ["calendar", "nextElapses"]);
  const requested = normalizeWorkflowScheduleCalendar(expected);
  const calendar = normalizeWorkflowScheduleCalendar(record.calendar);
  if (calendar.timezone !== requested.timezone
    || calendar.catchUp !== requested.catchUp) {
    throw new TypeError(
      "Workflow schedule calendar inspection changed timezone or catch-up authority",
    );
  }
  assertIsoDate(options.after, "workflow schedule calendar inspection base time");
  if (!Number.isSafeInteger(options.limit)
    || options.limit < 1
    || options.limit > WORKFLOW_SCHEDULE_LIMITS.challengeElapses) {
    throw new TypeError("Invalid workflow schedule calendar inspection limit");
  }
  if (!Array.isArray(record.nextElapses)
    || record.nextElapses.length < 1
    || record.nextElapses.length > options.limit) {
    throw new TypeError("Workflow schedule calendar inspection has invalid previews");
  }
  const base = Date.parse(options.after);
  let prior = base;
  const nextElapses = record.nextElapses.map((value, index) => {
    assertIsoDate(value, `workflow schedule calendar preview ${index + 1}`);
    const instant = Date.parse(value);
    if (instant <= prior) {
      throw new TypeError(
        "Workflow schedule calendar previews must be future and strictly increasing",
      );
    }
    prior = instant;
    return value;
  });
  return Object.freeze({
    calendar,
    nextElapses: Object.freeze(nextElapses),
  });
}

function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])) {
    throw new TypeError(
      "Workflow schedule calendar inspection has unexpected or missing properties",
    );
  }
}

function assertIsoDate(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new TypeError(`Invalid ${label}`);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`Invalid ${label}`);
  }
}
