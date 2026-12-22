import type { Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import type { UsageMeasurement } from "./durable-types.js";
import type { PrivateRunReport } from "./private-run-report.js";

/** What Pi's footer counts: tokens and the run's own cost estimate. */
interface Spend { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }

const UNATTRIBUTED = "workflow/unattributed";

/**
 * Session usage for a finished run, one record per agent model, so Pi's footer
 * and /session count what the workflow spent. Usage the report cannot pin to a
 * model (agents beyond its window, or without telemetry) is one
 * `workflow/unattributed` record: the records always sum to the run total.
 */
export function workflowUsageRecords(workflowId: string, report: PrivateRunReport): UsageRecord[] {
  const byModel = new Map<string, Spend>();
  let attributed = spend();
  for (const agent of report.agents) {
    if (!agent.model) continue;
    byModel.set(agent.model, add(byModel.get(agent.model) ?? spend(), spend(agent.usage)));
    attributed = add(attributed, spend(agent.usage));
  }
  const rest = remainder(spend(report.usage), attributed);
  if (spent(rest)) byModel.set(UNATTRIBUTED, add(byModel.get(UNATTRIBUTED) ?? spend(), rest));

  return [...byModel].filter(([, value]) => spent(value)).map(([route, value]) => {
    const slash = route.indexOf("/");
    return {
      kind: "workflow",
      provider: slash > 0 ? route.slice(0, slash) : route,
      model: slash > 0 ? route.slice(slash + 1) : route,
      usage: usage(value),
      note: workflowId,
    };
  });
}

function spend(measured?: UsageMeasurement): Spend {
  return {
    input: measured?.inputTokens ?? 0,
    output: measured?.outputTokens ?? 0,
    cacheRead: measured?.cacheReadTokens ?? 0,
    cacheWrite: measured?.cacheWriteTokens ?? 0,
    cost: measured?.cost ?? 0,
  };
}

function add(left: Spend, right: Spend): Spend {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    cost: left.cost + right.cost,
  };
}

/** Total minus attributed, never negative; float noise in cost rounds to zero. */
function remainder(total: Spend, attributed: Spend): Spend {
  const cost = total.cost - attributed.cost;
  return {
    input: Math.max(0, total.input - attributed.input),
    output: Math.max(0, total.output - attributed.output),
    cacheRead: Math.max(0, total.cacheRead - attributed.cacheRead),
    cacheWrite: Math.max(0, total.cacheWrite - attributed.cacheWrite),
    cost: cost > 1e-9 ? cost : 0,
  };
}

function spent(value: Spend): boolean {
  return value.input + value.output + value.cacheRead + value.cacheWrite > 0 || value.cost > 0;
}

/** The report keeps only the total cost, so Pi sees it as `total` alone. */
function usage(value: Spend): Usage {
  return {
    input: value.input,
    output: value.output,
    cacheRead: value.cacheRead,
    cacheWrite: value.cacheWrite,
    totalTokens: value.input + value.output + value.cacheRead + value.cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: value.cost },
  };
}
