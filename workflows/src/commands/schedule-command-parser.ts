import type { SafetyConfiguration } from "../runtime/durable-types.js";
import type { JsonObject } from "../types.js";
import type {
  WorkflowScheduleCalendar,
  WorkflowScheduleLease,
} from "../schedules/types.js";
import { tokenizeCommand } from "./command-tokenizer.js";

interface DefinitionOptions {
  name: string;
  workflow: string;
  args: JsonObject;
  calendar: WorkflowScheduleCalendar;
  lease: WorkflowScheduleLease;
  safety?: SafetyConfiguration;
}

export type ScheduleCommand =
  | { action: "help" }
  | { action: "list" }
  | { action: "doctor" }
  | {
      action: "inbox";
      operation: "list";
      includeSeen: boolean;
    }
  | {
      action: "inbox";
      operation: "inspect" | "ack" | "clear";
      reference: string;
    }
  | { action: "inspect"; reference: string }
  | ({ action: "create" } & DefinitionOptions)
  | ({ action: "replace"; reference: string } & DefinitionOptions)
  | {
      action: "renew";
      reference: string;
      lease: WorkflowScheduleLease;
    }
  | {
      action: "confirm";
      kind: "create" | "replace" | "renew" | "delete";
      challengeHash: string;
    }
  | {
      action: "pause" | "resume" | "unblock" | "run-now" | "delete";
      reference: string;
    };

export const SCHEDULE_SUBCOMMANDS = [
  "list",
  "doctor",
  "inspect",
  "inbox",
  "create",
  "confirm",
  "pause",
  "resume",
  "unblock",
  "run-now",
  "replace",
  "renew",
  "delete",
  "help",
] as const;

export function parseScheduleCommand(raw: string): ScheduleCommand {
  const argv = tokenizeCommand(raw.trim());
  if (argv.length === 0) return { action: "help" };
  const action = argv.shift()!;
  switch (action) {
    case "help":
      exact(argv, "/schedule help");
      return { action };
    case "list":
      exact(argv, "/schedule list");
      return { action };
    case "doctor":
      exact(argv, "/schedule doctor");
      return { action };
    case "inbox":
      return inboxCommand(argv);
    case "inspect":
    case "pause":
    case "resume":
    case "unblock":
    case "run-now":
    case "delete": {
      const reference = positional(argv, `/schedule ${action} SCHEDULE`);
      exact(argv, `/schedule ${action} SCHEDULE`);
      return { action, reference };
    }
    case "create":
      return { action, ...definitionOptions(argv, "/schedule create") };
    case "replace": {
      const reference = positional(
        argv,
        "/schedule replace SCHEDULE NAME WORKFLOW [OPTIONS]",
      );
      return {
        action,
        reference,
        ...definitionOptions(argv, "/schedule replace"),
      };
    }
    case "renew": {
      const reference = positional(
        argv,
        "/schedule renew SCHEDULE [LEASE OPTIONS]",
      );
      return {
        action,
        reference,
        lease: leaseOptions(argv, "/schedule renew"),
      };
    }
    case "confirm": {
      const kind = positional(
        argv,
        "/schedule confirm create|replace|renew|delete CHALLENGE",
      );
      if (kind !== "create"
        && kind !== "replace"
        && kind !== "renew"
        && kind !== "delete") {
        throw new Error(
          "Schedule confirmation kind must be create, replace, renew, or delete",
        );
      }
      const challengeHash = positional(
        argv,
        `/schedule confirm ${kind} CHALLENGE`,
      );
      exact(argv, `/schedule confirm ${kind} CHALLENGE`);
      if (!/^sha256:[a-f0-9]{64}$/u.test(challengeHash)) {
        throw new Error("Invalid workflow schedule challenge hash");
      }
      return { action, kind, challengeHash };
    }
    default:
      throw new Error(
        `Unknown /schedule command: ${action}\n${scheduleHelpText()}`,
      );
  }
}

export function scheduleHelpText(): string {
  return [
    "/schedule list",
    "/schedule doctor",
    "/schedule inspect SCHEDULE",
    "/schedule inbox [--all]",
    "/schedule inbox inspect ITEM",
    "/schedule inbox ack ITEM|all",
    "/schedule inbox clear ITEM|all",
    "/schedule create NAME WORKFLOW --calendar VALUE --timezone ZONE [--args JSON] [--catch-up once|none] [--max-runs N] [--valid-until ISO] [--safety JSON]",
    "/schedule confirm create|replace|renew|delete CHALLENGE",
    "/schedule pause SCHEDULE",
    "/schedule resume SCHEDULE",
    "/schedule unblock SCHEDULE",
    "/schedule run-now SCHEDULE",
    "/schedule replace SCHEDULE NAME WORKFLOW --calendar VALUE --timezone ZONE [--args JSON] [--catch-up once|none] [--max-runs N] [--valid-until ISO] [--safety JSON]",
    "/schedule renew SCHEDULE [--max-runs N] [--valid-until ISO]",
    "/schedule delete SCHEDULE",
    "",
    "Calendars must carry an explicit matching timezone. At least one finite lease bound is required.",
    "Create, replace, renew, and delete display an exact review before confirmation; new authority remains paused.",
  ].join("\n");
}

function inboxCommand(argv: string[]): ScheduleCommand {
  if (argv.length === 0) {
    return { action: "inbox", operation: "list", includeSeen: false };
  }
  const operation = argv.shift()!;
  if (operation === "--all") {
    exact(argv, "/schedule inbox [--all]");
    return { action: "inbox", operation: "list", includeSeen: true };
  }
  if (operation !== "inspect"
    && operation !== "ack"
    && operation !== "clear") {
    throw new Error(
      "Usage: /schedule inbox [--all]|inspect ITEM|ack ITEM|all|clear ITEM|all",
    );
  }
  const reference = positional(
    argv,
    `/schedule inbox ${operation} ${
      operation === "inspect" ? "ITEM" : "ITEM|all"
    }`,
  );
  exact(
    argv,
    `/schedule inbox ${operation} ${
      operation === "inspect" ? "ITEM" : "ITEM|all"
    }`,
  );
  if (operation === "inspect" && reference === "all") {
    throw new Error("/schedule inbox inspect requires one item");
  }
  if (reference !== "all"
    && !/^(?:attention_)?[a-f0-9]{8,64}$/u.test(reference)) {
    throw new Error("Invalid workflow schedule inbox reference");
  }
  return { action: "inbox", operation, reference };
}

function definitionOptions(
  argv: string[],
  command: "/schedule create" | "/schedule replace",
): DefinitionOptions {
  const name = positional(argv, `${command} NAME WORKFLOW [OPTIONS]`);
  const workflow = positional(argv, `${command} NAME WORKFLOW [OPTIONS]`);
  let args: JsonObject = {};
  let argsSeen = false;
  let onCalendar: string | undefined;
  let timezone: string | undefined;
  let catchUp: "once" | "none" = "once";
  let catchUpSeen = false;
  let maximumRuns: number | undefined;
  let validUntil: string | undefined;
  let safety: SafetyConfiguration | undefined;
  while (argv.length > 0) {
    const option = argv.shift()!;
    if (option === "--args" && !argsSeen) {
      args = jsonObject(value(argv, option), option);
      argsSeen = true;
    } else if (option === "--calendar" && onCalendar === undefined) {
      onCalendar = value(argv, option);
    } else if (option === "--timezone" && timezone === undefined) {
      timezone = value(argv, option);
    } else if (option === "--catch-up" && !catchUpSeen) {
      const mode = value(argv, option);
      if (mode !== "once" && mode !== "none") {
        throw new Error("--catch-up must be once or none");
      }
      catchUp = mode;
      catchUpSeen = true;
    } else if (option === "--max-runs" && maximumRuns === undefined) {
      maximumRuns = positiveInteger(value(argv, option), option);
    } else if (option === "--valid-until" && validUntil === undefined) {
      validUntil = value(argv, option);
    } else if (option === "--safety" && safety === undefined) {
      safety = jsonObject(
        value(argv, option),
        option,
      ) as unknown as SafetyConfiguration;
    } else {
      throw new Error(`Unknown or duplicate ${command} option: ${option}`);
    }
  }
  if (!onCalendar || !timezone) {
    throw new Error(`${command} requires --calendar and --timezone`);
  }
  const lease = finiteLease(maximumRuns, validUntil, command);
  return {
    name,
    workflow,
    args,
    calendar: { onCalendar, timezone, catchUp },
    lease,
    ...(safety ? { safety } : {}),
  };
}

function leaseOptions(
  argv: string[],
  command: "/schedule renew",
): WorkflowScheduleLease {
  let maximumRuns: number | undefined;
  let validUntil: string | undefined;
  while (argv.length > 0) {
    const option = argv.shift()!;
    if (option === "--max-runs" && maximumRuns === undefined) {
      maximumRuns = positiveInteger(value(argv, option), option);
    } else if (option === "--valid-until" && validUntil === undefined) {
      validUntil = value(argv, option);
    } else {
      throw new Error(`Unknown or duplicate ${command} option: ${option}`);
    }
  }
  return finiteLease(maximumRuns, validUntil, command);
}

function finiteLease(
  maximumRuns: number | undefined,
  validUntil: string | undefined,
  command: string,
): WorkflowScheduleLease {
  if (maximumRuns === undefined && validUntil === undefined) {
    throw new Error(
      `${command} requires --max-runs, --valid-until, or both`,
    );
  }
  return {
    ...(maximumRuns !== undefined ? { maximumRuns } : {}),
    ...(validUntil !== undefined ? { validUntil } : {}),
  };
}

function jsonObject(source: string, label: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`${label} must be valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as JsonObject;
}

function positiveInteger(source: string, label: string): number {
  if (!/^[1-9][0-9]*$/u.test(source)) {
    throw new Error(`${label} must be a positive integer`);
  }
  const value = Number(source);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} is too large`);
  }
  return value;
}

function positional(argv: string[], usage: string): string {
  const result = argv.shift();
  if (!result || result.startsWith("--")) {
    throw new Error(`Usage: ${usage}`);
  }
  return result;
}

function value(argv: string[], option: string): string {
  const result = argv.shift();
  if (result === undefined || result.startsWith("--")) {
    throw new Error(`${option} requires a value`);
  }
  return result;
}

function exact(argv: string[], usage: string): void {
  if (argv.length > 0) throw new Error(`Usage: ${usage}`);
}
