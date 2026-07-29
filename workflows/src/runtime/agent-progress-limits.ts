export const AGENT_PROGRESS_LIMITS = Object.freeze({
  messageScalars: 1_000,
  logScalars: 16_000,
  previewScalars: 1_000,
  metrics: 32,
  metricNameScalars: 64,
  metricUnitScalars: 64,
  metricAbsoluteValue: 1_000_000_000_000_000,
  recentWindow: 12,
  maximumRecentPage: 64,
  recentWorkspacePaths: 64,
  workspacePathScalars: 4_096,
} as const);

/** Hard storage bounds for concise durable agent instrumentation. */
export const AGENT_TELEMETRY_LIMITS = Object.freeze({
  retainedActivities: 32,
  activityBytes: 128 * 1024,
  activityPayloadBytes: 24 * 1024,
  overviewActivities: 8,
  /** Transient model/tool lifecycle events are reduced in memory between writes. */
  persistenceIntervalMs: 5_000,
} as const);

/** Health telemetry is advisory, so it must not turn long runs into write loops. */
export const COORDINATOR_TELEMETRY_LIMITS = Object.freeze({
  heartbeatMs: 60_000,
  staleMs: 125_000,
} as const);
