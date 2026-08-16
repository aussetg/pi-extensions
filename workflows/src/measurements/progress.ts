import type { MetricSampling } from "./metric-definition.js";
import type {
  WorkflowEffectProgressUpdate,
} from "../persistence/run-database-types.js";

export type WorkflowMeasurementPhase = "warmup" | "sample";

/**
 * Runs one normalized measurement sampling policy and reports only completed
 * invocations. A phase transition is reported before its first invocation.
 */
export async function runMeasurementInvocations<T>(
  sampling: MetricSampling,
  execute: (
    ordinal: number,
    phase: WorkflowMeasurementPhase,
  ) => T | Promise<T>,
  reportProgress: (update: WorkflowEffectProgressUpdate) => void,
): Promise<T[]> {
  const total = sampling.warmups + sampling.samples;
  const initialPhase: WorkflowMeasurementPhase =
    sampling.warmups > 0 ? "warmup" : "sample";
  reportProgress({
    message: initialPhase,
    current: 0,
    total,
  });

  const results: T[] = [];
  for (let ordinal = 0; ordinal < total; ordinal++) {
    const phase: WorkflowMeasurementPhase =
      ordinal < sampling.warmups ? "warmup" : "sample";
    if (ordinal === sampling.warmups && sampling.warmups > 0) {
      reportProgress({
        message: "sample",
        current: ordinal,
        total,
      });
    }
    results.push(await execute(ordinal, phase));
    reportProgress({
      message: phase,
      current: ordinal + 1,
      total,
    });
  }
  return results;
}
