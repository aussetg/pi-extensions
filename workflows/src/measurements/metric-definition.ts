import {
  canonicalJsonObject,
  canonicalJsonValue,
  deepFreezeJson,
} from "../definition/canonical-json.js";
import {
  DEFINITION_LIMITS,
  FLOW_NAME_PATTERN,
} from "../definition/limits.js";

export type MetricRole = "primary" | "guardrail" | "observe";
export type MetricDirection = "minimize" | "maximize";
export type MetricAggregate = "median" | "mean" | "min" | "max";
export type MetricDurationUnit = "ns" | "µs" | "ms" | "s" | "min" | "h";

export interface MetricSampling {
  warmups: number;
  samples: number;
}

export interface MetricTarget {
  kind: "value" | "relativeGain" | "absoluteGain";
  value: number;
}

export interface MetricImprovement {
  minimumAbsolute?: number;
  minimumRelative?: number;
}

export interface MetricGuardrail {
  reference: "baseline" | "best";
  maximumAbsoluteRegression?: number;
  maximumRelativeRegression?: number;
}

export type MetricRepresentation =
  | { kind: "number"; unit?: string }
  | { kind: "percent" }
  | { kind: "duration"; unit: MetricDurationUnit }
  | { kind: "bytes" };

/**
 * Exact, self-describing metric policy persisted with every measurement.
 *
 * `percent` values are ratios. `duration` values use the named source unit.
 * `bytes` values are byte counts. `number` values are never implicitly
 * scaled, and its optional unit is exact.
 */
export interface NormalizedMetricDefinition {
  output: string;
  title: string;
  role: MetricRole;
  direction: MetricDirection;
  representation: MetricRepresentation;
  aggregation: MetricAggregate;
  sampling: MetricSampling;
  target?: MetricTarget;
  improvement?: MetricImprovement;
  guardrail?: MetricGuardrail;
}

const DURATION_UNITS = new Set<MetricDurationUnit>([
  "ns",
  "µs",
  "ms",
  "s",
  "min",
  "h",
]);

const SOURCE_FIELDS = {
  primary: new Set([
    "aggregate",
    "direction",
    "format",
    "improvement",
    "output",
    "target",
    "title",
    "unit",
  ]),
  guardrail: new Set([
    "aggregate",
    "direction",
    "format",
    "maximumAbsoluteRegression",
    "maximumRelativeRegression",
    "output",
    "reference",
    "title",
    "unit",
  ]),
  observe: new Set([
    "aggregate",
    "direction",
    "format",
    "output",
    "title",
    "unit",
  ]),
} satisfies Record<MetricRole, Set<string>>;

/**
 * Converts one authored metric policy into its canonical durable definition.
 */
export function normalizeMetricDefinition(
  value: unknown,
  role: MetricRole,
  samplingValue: unknown,
): NormalizedMetricDefinition {
  const record = realmRecord(value, `${role} metric definition`);
  assertKeys(record, SOURCE_FIELDS[role], `${role} metric definition`);
  const output = metricOutput(record.output);
  const title = record.title === undefined
    ? humanize(output)
    : boundedString(record.title, "metric title", 192);
  const direction = metricDirection(record.direction);
  const format = record.format ?? "number";
  const representation = normalizeSourceRepresentation(
    format,
    record.unit,
  );
  const aggregation = normalizeAggregation(record.aggregate ?? "median");
  const sampling = normalizeMetricSampling(samplingValue);
  const target = record.target === undefined
    ? undefined
    : normalizeTarget(record.target, representation);
  const improvement = record.improvement === undefined
    ? undefined
    : normalizeImprovement(record.improvement);
  const guardrail = role === "guardrail"
    ? normalizeGuardrail({
        reference: record.reference,
        ...(record.maximumAbsoluteRegression !== undefined
          ? {
              maximumAbsoluteRegression:
                record.maximumAbsoluteRegression,
            }
          : {}),
        ...(record.maximumRelativeRegression !== undefined
          ? {
              maximumRelativeRegression:
                record.maximumRelativeRegression,
            }
          : {}),
      })
    : undefined;
  return canonicalMetricDefinition({
    output,
    title,
    role,
    direction,
    representation,
    aggregation,
    sampling,
    ...(target ? { target } : {}),
    ...(improvement ? { improvement } : {}),
    ...(guardrail ? { guardrail } : {}),
  });
}

/**
 * Strictly validates and canonicalizes a persisted metric-definition set.
 */
export function normalizeMetricDefinitions(
  value: unknown,
): NormalizedMetricDefinition[] {
  if (
    !Array.isArray(value)
    || value.length < 1
    || value.length > DEFINITION_LIMITS.measurementOutputs
  ) {
    throw new Error(
      "Metric definitions must be a non-empty bounded array",
    );
  }
  const definitions = value.map(normalizeCanonicalMetricDefinition);
  const outputs = new Set<string>();
  const roleCounts: Record<MetricRole, number> = {
    primary: 0,
    guardrail: 0,
    observe: 0,
  };
  for (const definition of definitions) {
    if (outputs.has(definition.output)) {
      throw new Error(`Metric output ${definition.output} is duplicated`);
    }
    outputs.add(definition.output);
    roleCounts[definition.role]++;
  }
  if (
    roleCounts.primary !== 1
    || roleCounts.guardrail > 8
    || roleCounts.observe > 8
  ) {
    throw new Error("Metric definition roles are invalid");
  }
  const sampling = definitions[0]!.sampling;
  if (definitions.some(definition =>
    definition.sampling.warmups !== sampling.warmups
    || definition.sampling.samples !== sampling.samples)) {
    throw new Error("Metric definitions use different sampling policies");
  }
  const rank: Record<MetricRole, number> = {
    primary: 0,
    guardrail: 1,
    observe: 2,
  };
  definitions.sort((left, right) =>
    rank[left.role] - rank[right.role]
    || left.output.localeCompare(right.output));
  return deepFreezeJson(canonicalJsonValue(
    definitions,
    metricJsonLimits(),
  )) as unknown as NormalizedMetricDefinition[];
}

export function normalizeMetricSampling(value: unknown): MetricSampling {
  if (value === undefined) return { warmups: 0, samples: 1 };
  const record = realmRecord(value, "metric sampling");
  assertRequiredExactKeys(
    record,
    new Set(["warmups", "samples"]),
    "metric sampling",
  );
  const warmups = boundedInteger(
    record.warmups,
    "metric warmups",
    0,
    DEFINITION_LIMITS.measurementWarmups,
  );
  const samples = boundedInteger(
    record.samples,
    "metric samples",
    1,
    DEFINITION_LIMITS.measurementSamples,
  );
  if (warmups + samples > DEFINITION_LIMITS.measurementInvocations) {
    throw new Error("Metric sampling exceeds the invocation bound");
  }
  return { warmups, samples };
}

export function aggregateMetricSamples(
  samples: readonly number[],
  aggregate: MetricAggregate,
): number {
  if (
    !Array.isArray(samples)
    || samples.length === 0
    || samples.length > DEFINITION_LIMITS.measurementSamples
  ) {
    throw new Error("Metric sample set is empty or exceeds its bound");
  }
  const normalized = samples.map(sample =>
    finiteMetricNumber(sample, "metric sample"));
  let value: number;
  if (aggregate === "min") value = Math.min(...normalized);
  else if (aggregate === "max") value = Math.max(...normalized);
  else if (aggregate === "mean") {
    value = 0;
    normalized.forEach((sample, index) => {
      value += (sample - value) / (index + 1);
    });
  } else if (aggregate === "median") {
    const sorted = [...normalized].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    value = sorted.length % 2 === 1
      ? sorted[middle]!
      : sorted[middle - 1]! / 2 + sorted[middle]! / 2;
  } else {
    throw new Error(`Unknown metric aggregation ${String(aggregate)}`);
  }
  return finiteMetricNumber(value, "aggregated metric value");
}

export function normalizeMetricValue(
  value: unknown,
  definition: NormalizedMetricDefinition,
  label: string,
): number {
  const normalized = finiteMetricNumber(value, label);
  if (
    normalized < 0
    && (
      definition.representation.kind === "duration"
      || definition.representation.kind === "bytes"
    )
  ) {
    throw new Error(`${label} must not be negative`);
  }
  return normalized;
}

export function finiteMetricNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be finite`);
  }
  return Object.is(value, -0) ? 0 : value;
}

export function metricJsonLimits() {
  return {
    maxBytes: DEFINITION_LIMITS.structuralValueBytes,
    maxDepth: DEFINITION_LIMITS.structuralValueDepth,
    maxNodes: DEFINITION_LIMITS.structuralValueNodes,
    maxStringScalars: DEFINITION_LIMITS.structuralStringScalars,
  };
}

function normalizeCanonicalMetricDefinition(
  value: unknown,
): NormalizedMetricDefinition {
  const record = realmRecord(value, "canonical metric definition");
  assertKeys(record, new Set([
    "aggregation",
    "direction",
    "guardrail",
    "improvement",
    "output",
    "representation",
    "role",
    "sampling",
    "target",
    "title",
  ]), "canonical metric definition");
  const output = metricOutput(record.output);
  const title = boundedString(record.title, "metric title", 192);
  const role = metricRole(record.role);
  const direction = metricDirection(record.direction);
  const representation = normalizeCanonicalRepresentation(
    record.representation,
  );
  const aggregation = normalizeAggregation(record.aggregation);
  if (
    !Object.prototype.hasOwnProperty.call(record, "sampling")
    || record.sampling === undefined
  ) {
    throw new Error(
      "canonical metric definition.sampling is required",
    );
  }
  const sampling = normalizeMetricSampling(record.sampling);
  const target = record.target === undefined
    ? undefined
    : normalizeTarget(record.target, representation);
  const improvement = record.improvement === undefined
    ? undefined
    : normalizeImprovement(record.improvement);
  const guardrail = record.guardrail === undefined
    ? undefined
    : normalizeGuardrail(record.guardrail);
  if (
    (role === "primary" && guardrail !== undefined)
    || (
      role === "guardrail"
      && (
        guardrail === undefined
        || target !== undefined
        || improvement !== undefined
      )
    )
    || (
      role === "observe"
      && (
        target !== undefined
        || improvement !== undefined
        || guardrail !== undefined
      )
    )
  ) {
    throw new Error("Metric role and policy fields are contradictory");
  }
  return canonicalMetricDefinition({
    output,
    title,
    role,
    direction,
    representation,
    aggregation,
    sampling,
    ...(target ? { target } : {}),
    ...(improvement ? { improvement } : {}),
    ...(guardrail ? { guardrail } : {}),
  });
}

function canonicalMetricDefinition(
  definition: NormalizedMetricDefinition,
): NormalizedMetricDefinition {
  return deepFreezeJson(canonicalJsonObject({
    output: definition.output,
    title: definition.title,
    role: definition.role,
    direction: definition.direction,
    representation: definition.representation,
    aggregation: definition.aggregation,
    sampling: definition.sampling,
    ...(definition.target ? { target: definition.target } : {}),
    ...(definition.improvement
      ? { improvement: definition.improvement }
      : {}),
    ...(definition.guardrail
      ? { guardrail: definition.guardrail }
      : {}),
  }, metricJsonLimits())) as unknown as NormalizedMetricDefinition;
}

function normalizeSourceRepresentation(
  format: unknown,
  unit: unknown,
): MetricRepresentation {
  if (!["number", "percent", "duration", "bytes"].includes(String(format))) {
    throw new Error("Metric format is invalid");
  }
  if (format === "number") {
    return unit === undefined
      ? { kind: "number" }
      : {
          kind: "number",
          unit: boundedString(unit, "metric unit", 192),
        };
  }
  if (format === "percent") {
    if (unit !== undefined) {
      throw new Error(
        "Percent metrics are ratios and must not declare a unit",
      );
    }
    return { kind: "percent" };
  }
  if (format === "duration") {
    if (
      typeof unit !== "string"
      || !DURATION_UNITS.has(unit as MetricDurationUnit)
    ) {
      throw new Error(
        "Duration metrics require a normalized source unit",
      );
    }
    return { kind: "duration", unit: unit as MetricDurationUnit };
  }
  if (unit !== undefined) {
    throw new Error(
      "Byte metrics are byte counts and must not declare a unit",
    );
  }
  return { kind: "bytes" };
}

function normalizeCanonicalRepresentation(
  value: unknown,
): MetricRepresentation {
  const record = realmRecord(value, "metric representation");
  if (record.kind === "number") {
    assertKeys(
      record,
      new Set(["kind", "unit"]),
      "number metric representation",
    );
    return record.unit === undefined
      ? { kind: "number" }
      : {
          kind: "number",
          unit: boundedString(record.unit, "metric unit", 192),
        };
  }
  if (record.kind === "percent") {
    assertRequiredExactKeys(
      record,
      new Set(["kind"]),
      "percent metric representation",
    );
    return { kind: "percent" };
  }
  if (record.kind === "duration") {
    assertRequiredExactKeys(
      record,
      new Set(["kind", "unit"]),
      "duration metric representation",
    );
    if (
      typeof record.unit !== "string"
      || !DURATION_UNITS.has(record.unit as MetricDurationUnit)
    ) {
      throw new Error("Duration metric source unit is invalid");
    }
    return {
      kind: "duration",
      unit: record.unit as MetricDurationUnit,
    };
  }
  if (record.kind === "bytes") {
    assertRequiredExactKeys(
      record,
      new Set(["kind"]),
      "byte metric representation",
    );
    return { kind: "bytes" };
  }
  throw new Error("Metric representation is invalid");
}

function normalizeTarget(
  value: unknown,
  representation: MetricRepresentation,
): MetricTarget {
  const record = realmRecord(value, "metric target");
  assertRequiredExactKeys(
    record,
    new Set(["kind", "value"]),
    "metric target",
  );
  if (
    !["value", "relativeGain", "absoluteGain"].includes(String(record.kind))
  ) {
    throw new Error("Metric target kind is invalid");
  }
  const target = finiteMetricNumber(record.value, "metric target value");
  if (
    (record.kind !== "value" && target < 0)
    || (
      record.kind === "value"
      && target < 0
      && (
        representation.kind === "duration"
        || representation.kind === "bytes"
      )
    )
  ) {
    throw new Error("Metric target is outside its representation");
  }
  return { kind: record.kind as MetricTarget["kind"], value: target };
}

function normalizeImprovement(value: unknown): MetricImprovement {
  const record = realmRecord(value, "metric improvement");
  assertKeys(
    record,
    new Set(["minimumAbsolute", "minimumRelative"]),
    "metric improvement",
  );
  if (
    record.minimumAbsolute === undefined
    && record.minimumRelative === undefined
  ) {
    throw new Error(
      "Metric improvement must declare at least one threshold",
    );
  }
  const minimumAbsolute = record.minimumAbsolute === undefined
    ? undefined
    : nonNegative(
        record.minimumAbsolute,
        "minimum absolute improvement",
      );
  const minimumRelative = record.minimumRelative === undefined
    ? undefined
    : nonNegative(
        record.minimumRelative,
        "minimum relative improvement",
      );
  return {
    ...(minimumAbsolute !== undefined ? { minimumAbsolute } : {}),
    ...(minimumRelative !== undefined ? { minimumRelative } : {}),
  };
}

function normalizeGuardrail(value: unknown): MetricGuardrail {
  const record = realmRecord(value, "metric guardrail");
  assertKeys(record, new Set([
    "maximumAbsoluteRegression",
    "maximumRelativeRegression",
    "reference",
  ]), "metric guardrail");
  if (record.reference !== "baseline" && record.reference !== "best") {
    throw new Error(
      "Metric guardrail reference must be baseline or best",
    );
  }
  if (
    record.maximumAbsoluteRegression === undefined
    && record.maximumRelativeRegression === undefined
  ) {
    throw new Error(
      "Metric guardrail must declare at least one maximum regression",
    );
  }
  const maximumAbsoluteRegression =
    record.maximumAbsoluteRegression === undefined
      ? undefined
      : nonNegative(
          record.maximumAbsoluteRegression,
          "maximum absolute regression",
        );
  const maximumRelativeRegression =
    record.maximumRelativeRegression === undefined
      ? undefined
      : nonNegative(
          record.maximumRelativeRegression,
          "maximum relative regression",
        );
  return {
    reference: record.reference,
    ...(maximumAbsoluteRegression !== undefined
      ? { maximumAbsoluteRegression }
      : {}),
    ...(maximumRelativeRegression !== undefined
      ? { maximumRelativeRegression }
      : {}),
  };
}

function realmRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    const constructor = Object.getOwnPropertyDescriptor(
      prototype,
      "constructor",
    );
    if (
      Object.getPrototypeOf(prototype) !== null
      || !constructor
      || !("value" in constructor)
      || constructor.value?.name !== "Object"
    ) {
      throw new Error(`${label} must be a plain object`);
    }
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (
      !descriptor.enumerable
      || descriptor.get
      || descriptor.set
      || !("value" in descriptor)
    ) {
      throw new Error(
        `${label}.${key} must be an enumerable data property`,
      );
    }
  }
  return value as Record<string, unknown>;
}

function assertKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} contains unknown field ${key}`);
    }
  }
}

function assertRequiredExactKeys(
  record: Record<string, unknown>,
  expected: Set<string>,
  label: string,
): void {
  assertKeys(record, expected, label);
  for (const key of expected) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new Error(`${label}.${key} is required`);
    }
  }
}

function boundedString(
  value: unknown,
  label: string,
  maximum: number,
): string {
  if (
    typeof value !== "string"
    || value.trim() === ""
    || Array.from(value).length > maximum
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(
      `${label} must contain 1–${maximum} safe Unicode scalars`,
    );
  }
  return value;
}

function boundedInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    !Number.isSafeInteger(value)
    || (value as number) < minimum
    || (value as number) > maximum
  ) {
    throw new Error(
      `${label} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return value as number;
}

function nonNegative(value: unknown, label: string): number {
  const number = finiteMetricNumber(value, label);
  if (number < 0) throw new Error(`${label} must be non-negative`);
  return number;
}

function metricOutput(value: unknown): string {
  if (typeof value !== "string" || !FLOW_NAME_PATTERN.test(value)) {
    throw new Error("Metric output is invalid");
  }
  return value;
}

function metricRole(value: unknown): MetricRole {
  if (
    value !== "primary"
    && value !== "guardrail"
    && value !== "observe"
  ) {
    throw new Error("Metric role is invalid");
  }
  return value;
}

function metricDirection(value: unknown): MetricDirection {
  if (value !== "minimize" && value !== "maximize") {
    throw new Error("Metric direction must be minimize or maximize");
  }
  return value;
}

function normalizeAggregation(value: unknown): MetricAggregate {
  if (!["median", "mean", "min", "max"].includes(String(value))) {
    throw new Error("Metric aggregation is invalid");
  }
  return value as MetricAggregate;
}

function humanize(id: string): string {
  const value = id.replace(/[-_]+/g, " ");
  return value[0]!.toUpperCase() + value.slice(1);
}
