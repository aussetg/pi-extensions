import { describe, expect, it } from "vitest";
import {
  normalizeMetricDefinition,
  normalizeMetricDefinitions,
} from "../src/measurements/metric-definition.js";

const SAMPLING = { warmups: 2, samples: 5 };

describe("metric definitions", () => {
  it("normalizes exact numeric representations without inventing scales", () => {
    expect(normalizeMetricDefinition({
      output: "requests",
      direction: "maximize",
    }, "primary", SAMPLING)).toEqual({
      output: "requests",
      title: "Requests",
      role: "primary",
      direction: "maximize",
      representation: { kind: "number" },
      aggregation: "median",
      sampling: SAMPLING,
    });

    expect(normalizeMetricDefinition({
      output: "percentage_points",
      direction: "minimize",
      format: "number",
      unit: "%",
    }, "observe", SAMPLING).representation).toEqual({
      kind: "number",
      unit: "%",
    });

    expect(normalizeMetricDefinition({
      output: "success_ratio",
      direction: "maximize",
      format: "percent",
    }, "observe", SAMPLING).representation).toEqual({
      kind: "percent",
    });

    expect(normalizeMetricDefinition({
      output: "elapsed",
      direction: "minimize",
      format: "duration",
      unit: "ms",
    }, "observe", SAMPLING).representation).toEqual({
      kind: "duration",
      unit: "ms",
    });

    expect(normalizeMetricDefinition({
      output: "resident",
      direction: "minimize",
      format: "bytes",
    }, "observe", SAMPLING).representation).toEqual({
      kind: "bytes",
    });
  });

  it("rejects missing units, pre-scaled values, and invented units", () => {
    expect(() => normalizeMetricDefinition({
      output: "elapsed",
      direction: "minimize",
      format: "duration",
    }, "observe", SAMPLING)).toThrow("normalized source unit");

    expect(() => normalizeMetricDefinition({
      output: "elapsed",
      direction: "minimize",
      format: "duration",
      unit: "ticks",
    }, "observe", SAMPLING)).toThrow("normalized source unit");

    expect(() => normalizeMetricDefinition({
      output: "success",
      direction: "maximize",
      format: "percent",
      unit: "%",
    }, "observe", SAMPLING)).toThrow("ratios");

    expect(() => normalizeMetricDefinition({
      output: "resident",
      direction: "minimize",
      format: "bytes",
      unit: "MiB",
    }, "observe", SAMPLING)).toThrow("byte counts");
  });

  it("strictly validates canonical roles and shared sampling", () => {
    const primary = normalizeMetricDefinition({
      output: "latency",
      direction: "minimize",
      format: "duration",
      unit: "ms",
    }, "primary", SAMPLING);
    const guardrail = normalizeMetricDefinition({
      output: "memory",
      direction: "minimize",
      format: "bytes",
      reference: "best",
      maximumRelativeRegression: 0.05,
    }, "guardrail", SAMPLING);

    expect(normalizeMetricDefinitions([
      guardrail,
      primary,
    ])).toEqual([primary, guardrail]);

    expect(() => normalizeMetricDefinitions([{
      ...primary,
      representation: { kind: "duration" },
    }])).toThrow("required");

    const { sampling: _sampling, ...withoutSampling } = primary;
    expect(() => normalizeMetricDefinitions([
      withoutSampling,
    ])).toThrow("canonical metric definition.sampling is required");

    expect(() => normalizeMetricDefinitions([{
      ...primary,
      sampling: undefined,
    }])).toThrow("canonical metric definition.sampling is required");

    expect(() => normalizeMetricDefinitions([
      primary,
      {
        ...guardrail,
        sampling: { warmups: 0, samples: 1 },
      },
    ])).toThrow("different sampling");

    expect(() => normalizeMetricDefinitions([{
      ...primary,
      role: "observe",
      target: { kind: "value", value: 1 },
    }])).toThrow("contradictory");
  });
});
