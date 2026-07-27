import fs from "node:fs";
import { spawn } from "node:child_process";
import {
  normalizeWorkflowScheduleCalendarInspection,
  type WorkflowScheduleCalendarInspectOptions,
  type WorkflowScheduleCalendarInspection,
  type WorkflowScheduleCalendarInspector,
} from "../schedules/calendar.js";
import {
  normalizeWorkflowScheduleCalendar,
} from "../schedules/contracts.js";
import {
  WORKFLOW_SCHEDULE_LIMITS,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  type WorkflowScheduleCalendar,
} from "../schedules/types.js";

const MAXIMUM_OUTPUT_BYTES = 64 * 1024;
const UTC_ELAPSE =
  /^\s*(Next elapse|Iteration #([2-9]|[1-9][0-9]+)): (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([0-9]{4}-[0-9]{2}-[0-9]{2}) ([0-9]{2}:[0-9]{2}:[0-9]{2}) UTC$/u;

export interface SystemdWorkflowScheduleCalendarInspectorOptions {
  systemdAnalyzePath?: string;
  timeoutMs?: number;
}

/**
 * The only parser boundary between reviewed calendar authority and
 * systemd-analyze's human-readable output. The process receives one argv
 * value, a fixed locale and UTC display time; no shell or ambient locale is
 * involved.
 */
export class SystemdWorkflowScheduleCalendarInspector
implements WorkflowScheduleCalendarInspector {
  readonly systemdAnalyzePath: string;
  private readonly timeoutMs: number;

  constructor(
    options: SystemdWorkflowScheduleCalendarInspectorOptions = {},
  ) {
    this.systemdAnalyzePath = options.systemdAnalyzePath
      ?? "/usr/bin/systemd-analyze";
    this.timeoutMs = boundedInteger(
      options.timeoutMs ?? 5_000,
      "systemd calendar inspection timeout",
      100,
      30_000,
    );
  }

  async inspect(
    value: WorkflowScheduleCalendar,
    options: WorkflowScheduleCalendarInspectOptions,
  ): Promise<WorkflowScheduleCalendarInspection> {
    const calendar = normalizeWorkflowScheduleCalendar(value);
    // Validate these before invoking an external process and again through
    // the shared inspection normalizer before returning evidence.
    const requested = normalizeWorkflowScheduleCalendarInspectionOptions(options);
    await fs.promises.access(
      this.systemdAnalyzePath,
      fs.constants.X_OK,
    );
    // Inspect the maximum reviewed horizon even when a caller asks to display
    // fewer entries. The durable minimum-spacing gate remains authoritative,
    // while this prevents obviously over-frequent timers from waking it.
    const iterations = Math.max(
      requested.limit,
      WORKFLOW_SCHEDULE_LIMITS.challengeElapses,
    );
    const result = await processResult(
      this.systemdAnalyzePath,
      [
        "calendar",
        `--iterations=${iterations}`,
        `--base-time=${systemdBaseTime(requested.after)}`,
        calendar.onCalendar,
      ],
      this.timeoutMs,
    );
    if (result.error) {
      throw new Error("Could not execute systemd calendar inspection", {
        cause: result.error,
      });
    }
    if (result.signal || result.code !== 0) {
      throw new Error(
        boundedMessage(result.stderr)
          || "systemd rejected the workflow schedule calendar",
      );
    }
    const parsed = parseSystemdCalendarOutput(result.stdout);
    const normalizedCalendar = normalizeWorkflowScheduleCalendar({
      onCalendar: parsed.normalized,
      timezone: calendar.timezone,
      catchUp: calendar.catchUp,
    });
    assertMinimumSpacing(parsed.nextElapses);
    return normalizeWorkflowScheduleCalendarInspection({
      calendar: normalizedCalendar,
      nextElapses: parsed.nextElapses.slice(0, requested.limit),
    }, calendar, requested);
  }
}

interface CalendarProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function normalizeWorkflowScheduleCalendarInspectionOptions(
  value: WorkflowScheduleCalendarInspectOptions,
): WorkflowScheduleCalendarInspectOptions {
  if (!value || typeof value !== "object") {
    throw new TypeError("Workflow schedule calendar inspection options are missing");
  }
  const after = new Date(value.after);
  if (!Number.isFinite(after.getTime()) || after.toISOString() !== value.after) {
    throw new TypeError("Invalid workflow schedule calendar inspection base time");
  }
  if (!Number.isSafeInteger(value.limit)
    || value.limit < 1
    || value.limit > WORKFLOW_SCHEDULE_LIMITS.challengeElapses) {
    throw new TypeError("Invalid workflow schedule calendar inspection limit");
  }
  return Object.freeze({ after: value.after, limit: value.limit });
}

function parseSystemdCalendarOutput(source: string): {
  normalized: string;
  nextElapses: string[];
} {
  if (Buffer.byteLength(source, "utf8") > MAXIMUM_OUTPUT_BYTES) {
    throw new Error("systemd calendar inspection output is too large");
  }
  const normalizedLines = source.split("\n")
    .filter(line => line.startsWith("Normalized form: "));
  if (normalizedLines.length !== 1) {
    throw new Error("systemd calendar inspection omitted one normalized form");
  }
  const normalized = normalizedLines[0]!.slice("Normalized form: ".length);
  // systemd-analyze 261 does not render subsecond elapses, so accepting them
  // would turn rounded display text into false review evidence.
  if (/[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]/u.test(normalized)) {
    throw new Error("Subsecond workflow schedule calendars are unsupported");
  }
  const nextElapses: string[] = [];
  for (const line of source.split("\n")) {
    if (!/^\s*(?:Next elapse|Iteration #)/u.test(line)) continue;
    if (/^\s*Next elapse: never$/u.test(line)) continue;
    const match = UTC_ELAPSE.exec(line);
    if (!match) {
      throw new Error("systemd calendar inspection returned malformed elapse evidence");
    }
    const expectedLabel = nextElapses.length === 0
      ? "Next elapse"
      : `Iteration #${nextElapses.length + 1}`;
    if (match[1] !== expectedLabel) {
      throw new Error("systemd calendar inspection returned discontinuous elapse evidence");
    }
    const timestamp = new Date(`${match[3]}T${match[4]}Z`);
    if (!Number.isFinite(timestamp.getTime())) {
      throw new Error("systemd calendar inspection returned an invalid UTC elapse");
    }
    nextElapses.push(timestamp.toISOString());
  }
  if (nextElapses.length === 0) {
    throw new Error("Workflow schedule calendar has no future elapse");
  }
  return { normalized, nextElapses };
}

function assertMinimumSpacing(nextElapses: readonly string[]): void {
  for (let index = 1; index < nextElapses.length; index++) {
    const spacing = Date.parse(nextElapses[index]!)
      - Date.parse(nextElapses[index - 1]!);
    if (spacing < WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS) {
      throw new Error(
        `Workflow schedule calendar elapses less than ${
          WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS / 60_000
        } minutes apart`,
      );
    }
  }
}

function systemdBaseTime(value: string): string {
  return `@${(Date.parse(value) / 1_000).toFixed(3)}`;
}

async function processResult(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CalendarProcessResult> {
  const child = spawn(command, args, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "UTC",
    },
  });
  let stdout = "";
  let stderr = "";
  let outputBytes = 0;
  let error: Error | undefined;
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  const append = (current: string, chunk: string): string => {
    outputBytes += Buffer.byteLength(chunk, "utf8");
    return outputBytes <= MAXIMUM_OUTPUT_BYTES ? current + chunk : current;
  };
  child.stdout!.on("data", (chunk: string) => {
    stdout = append(stdout, chunk);
  });
  child.stderr!.on("data", (chunk: string) => {
    stderr = append(stderr, chunk);
  });
  child.once("error", value => {
    error = value;
  });
  const completed = new Promise<CalendarProcessResult>(resolve => {
    child.once("close", (code, signal) => resolve({
      code,
      signal,
      stdout,
      stderr,
      ...(error ? { error } : {}),
    }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  timer.unref?.();
  try {
    const result = await completed;
    if (outputBytes > MAXIMUM_OUTPUT_BYTES) {
      throw new Error("systemd calendar inspection output is too large");
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function boundedMessage(value: string): string {
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .slice(0, 512)
    .join("");
}

function boundedInteger(
  value: number,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(
      `${label} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return value;
}
