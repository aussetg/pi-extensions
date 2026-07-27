import type { WorkflowRegistry } from "../registry/structured-workflows.js";
import { SCHEDULE_SUBCOMMANDS } from "./schedule-command-parser.js";

interface Completion {
  value: string;
  label: string;
}

const DEFINITION_OPTIONS = [
  "--args",
  "--calendar",
  "--timezone",
  "--catch-up",
  "--max-runs",
  "--valid-until",
  "--safety",
] as const;

export function createScheduleArgumentCompletions(
  registry: WorkflowRegistry,
): (argumentPrefix: string) => Completion[] | null {
  return argumentPrefix => {
    const { complete, current } = partialTokens(argumentPrefix);
    if (complete.length === 0) {
      return prefixed(SCHEDULE_SUBCOMMANDS, current);
    }
    const command = complete[0]!;
    if (command === "confirm" && complete.length === 1) {
      return prefixed(["create", "replace", "renew", "delete"], current);
    }
    if (command === "inbox" && complete.length === 1) {
      return prefixed(["--all", "inspect", "ack", "clear"], current);
    }
    const workflowPosition = command === "create"
      ? 2
      : command === "replace"
        ? 3
        : -1;
    if (complete.length === workflowPosition) {
      return prefixed(workflowReferences(registry), current);
    }
    if ((command === "create" || command === "replace")
      && complete.at(-1) === "--catch-up") {
      return prefixed(["once", "none"], current);
    }
    if ((command === "create" || command === "replace")
      && current.startsWith("--")) {
      return prefixed(DEFINITION_OPTIONS, current);
    }
    if (command === "renew" && current.startsWith("--")) {
      return prefixed(["--max-runs", "--valid-until"], current);
    }
    return null;
  };
}

function workflowReferences(registry: WorkflowRegistry): string[] {
  const refs = registry.list();
  const counts = new Map<string, number>();
  for (const ref of refs) {
    counts.set(ref.name, (counts.get(ref.name) ?? 0) + 1);
  }
  return refs.map(ref =>
    counts.get(ref.name) === 1 ? ref.name : ref.id);
}

function prefixed(
  values: readonly string[],
  prefix: string,
): Completion[] | null {
  const result = [...new Set(values)]
    .filter(value => value.startsWith(prefix))
    .sort()
    .map(value => ({ value, label: value }));
  return result.length > 0 ? result : null;
}

function partialTokens(
  input: string,
): { complete: string[]; current: string } {
  const trailingSpace = /\s$/u.test(input);
  const tokens = input.trim().split(/\s+/u).filter(Boolean);
  return trailingSpace
    ? { complete: tokens, current: "" }
    : {
        complete: tokens.slice(0, -1),
        current: tokens.at(-1) ?? "",
      };
}
