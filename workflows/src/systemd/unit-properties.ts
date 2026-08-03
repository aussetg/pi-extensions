import type { SafetyConfiguration } from "../runtime/durable-types.js";

export const WORKFLOW_UNIT_KINDS = [
  "coordinator",
  "agent",
  "command",
  "verification",
  "measurement",
] as const;

export type WorkflowUnitKind = (typeof WORKFLOW_UNIT_KINDS)[number];

export interface UnitResourcePolicy {
  memoryMaxBytes: number;
  tasksMax: number;
  cpuQuotaPercent: number;
  cpuWeight: number;
  ioWeight: number;
  timeoutStopMs: number;
}

const GIB = 1024 ** 3;

export const PROPOSAL_WRITER_SYSTEMD_POLICY = Object.freeze({
  user: 2_000,
  group: 2_000,
  memoryMaxBytes: 4 * GIB,
  tasksMax: 512,
  cpuQuotaPercent: 400,
  timeoutStopMs: 2_000,
  workspaceDestination: "/workspace",
});

export const PROPOSAL_PUBLISHER_SYSTEMD_POLICY = Object.freeze({
  user: 2_000,
  group: 2_000,
  memoryMaxBytes: 512 * 1024 * 1024,
  tasksMax: 4,
  runtimeMaxMs: 120_000,
  timeoutStopMs: 5_000,
  rootFilesystem: "empty-private-root-with-static-publisher",
  proposalDestination: "/proposal",
  candidateDestination: "/candidate",
});

/** Closed publisher property set mirrored by the reviewed system-manager runner. */
export function proposalPublisherUnitPropertyAssignments():
readonly string[] {
  const policy = PROPOSAL_PUBLISHER_SYSTEMD_POLICY;
  return Object.freeze([
    "Type=exec",
    "CollectMode=inactive-or-failed",
    `User=${policy.user}`,
    `Group=${policy.group}`,
    "SupplementaryGroups=",
    "Delegate=no",
    "KillMode=control-group",
    `TimeoutStopSec=${policy.timeoutStopMs}ms`,
    `RuntimeMaxSec=${policy.runtimeMaxMs}ms`,
    `MemoryMax=${policy.memoryMaxBytes}`,
    "MemorySwapMax=0",
    "MemoryZSwapMax=0",
    `TasksMax=${policy.tasksMax}`,
    "UMask=0077",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "PrivatePIDs=yes",
    "PrivateNetwork=yes",
    "PrivateIPC=yes",
    "PrivateDevices=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "InaccessiblePaths=/usr",
    "ProtectHome=yes",
    "ProtectControlGroups=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "ProtectProc=invisible",
    "ProcSubset=pid",
    "RestrictNamespaces=yes",
    "RestrictRealtime=yes",
    "LockPersonality=yes",
    "MemoryDenyWriteExecute=yes",
    "KeyringMode=private",
    "RemoveIPC=yes",
  ]);
}

/**
 * Closed property set submitted to the system manager by the reviewed writer
 * launcher. This is deliberately separate from user-manager workflow units:
 * a user service must never be able to impersonate the writer role.
 */
export function proposalWriterUnitPropertyAssignments(): readonly string[] {
  const policy = PROPOSAL_WRITER_SYSTEMD_POLICY;
  return Object.freeze([
    "Type=exec",
    "ExitType=cgroup",
    "CollectMode=inactive-or-failed",
    `User=${policy.user}`,
    `Group=${policy.group}`,
    "SupplementaryGroups=",
    "Delegate=no",
    "KillMode=control-group",
    `TimeoutStopSec=${policy.timeoutStopMs}ms`,
    `MemoryMax=${policy.memoryMaxBytes}`,
    "MemorySwapMax=0",
    "MemoryZSwapMax=0",
    `TasksMax=${policy.tasksMax}`,
    `CPUQuota=${policy.cpuQuotaPercent}%`,
    "UMask=0077",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "PrivatePIDs=yes",
    "PrivateNetwork=yes",
    "PrivateIPC=yes",
    "PrivateDevices=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ProtectControlGroups=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "RestrictNamespaces=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "MemoryDenyWriteExecute=yes",
    "KeyringMode=private",
    "RemoveIPC=yes",
  ]);
}

/** Read-only provider properties used by the mount-revalidation probe. */
export function proposalProviderUnitPropertyAssignments(input: {
  uid: number;
  gid: number;
}): readonly string[] {
  integer(input.uid, "provider UID", 1, 0xffff_ffff);
  integer(input.gid, "provider GID", 1, 0xffff_ffff);
  return Object.freeze([
    "Type=exec",
    "CollectMode=inactive-or-failed",
    `User=${input.uid}`,
    `Group=${input.gid}`,
    "SupplementaryGroups=",
    "Delegate=no",
    "KillMode=control-group",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "PrivatePIDs=yes",
    "PrivateIPC=yes",
    "PrivateDevices=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    "ProtectControlGroups=yes",
    "RestrictNamespaces=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "KeyringMode=private",
  ]);
}

/**
 * Machine policy for every transient workflow service. These are host policy,
 * not workflow semantics or replay identity.
 */
export const WORKFLOW_UNIT_POLICIES: Readonly<Record<WorkflowUnitKind, Readonly<UnitResourcePolicy>>> =
  Object.freeze({
    coordinator: policy(2 * GIB, 1_024, 400, 200, 100, 5_000),
    agent: policy(4 * GIB, 512, 400, 100, 100, 2_000),
    command: policy(4 * GIB, 512, 400, 100, 100, 1_000),
    verification: policy(4 * GIB, 512, 400, 150, 150, 2_000),
    measurement: policy(4 * GIB, 512, 400, 200, 200, 2_000),
  });

export interface UnitPropertyOptions {
  policy?: UnitResourcePolicy;
  cpuAffinity?: readonly number[];
  sandbox?: {
    network: "host" | "private";
    inaccessiblePaths?: readonly string[];
    readOnlyPaths?: readonly string[];
    readWritePaths?: readonly string[];
  };
}

export function unitResourcePolicy(
  kind: WorkflowUnitKind,
  safety?: SafetyConfiguration,
): UnitResourcePolicy {
  const base = WORKFLOW_UNIT_POLICIES[kind];
  if (!safety) return { ...base };
  return validateUnitResourcePolicy({
    memoryMaxBytes: safety.memoryBytes,
    tasksMax: safety.tasks,
    cpuQuotaPercent: safety.cpuQuotaPercent,
    cpuWeight: safety.cpuWeight,
    ioWeight: base.ioWeight,
    timeoutStopMs: kind === "command"
      ? Math.min(base.timeoutStopMs, safety.commandTimeoutMs)
      : base.timeoutStopMs,
  });
}

/** Closed property set used by the launcher for all workflow-owned services. */
export function unitPropertyAssignments(
  kind: WorkflowUnitKind,
  options: UnitPropertyOptions = {},
): readonly string[] {
  const resource = validateUnitResourcePolicy(options.policy ?? WORKFLOW_UNIT_POLICIES[kind]);
  const assignments = [
    `MemoryMax=${resource.memoryMaxBytes}`,
    "MemorySwapMax=0",
    "MemoryZSwapMax=0",
    `TasksMax=${resource.tasksMax}`,
    `CPUWeight=${resource.cpuWeight}`,
    `CPUQuota=${resource.cpuQuotaPercent}%`,
    `IOWeight=${resource.ioWeight}`,
    "KillMode=mixed",
    `TimeoutStopSec=${resource.timeoutStopMs}ms`,
    "CollectMode=inactive",
  ];
  if (kind === "coordinator") assignments.push("Restart=on-failure", "RestartSec=250ms");
  if (options.cpuAffinity !== undefined) {
    assignments.push(`CPUAffinity=${normalizeCpuAffinity(options.cpuAffinity).join(" ")}`);
  }
  if (options.sandbox) {
    assignments.push(
      "UMask=0077",
      "NoNewPrivileges=yes",
      "CapabilityBoundingSet=",
      "AmbientCapabilities=",
      "PrivatePIDs=yes",
      "PrivateIPC=yes",
      "PrivateDevices=yes",
      "PrivateTmp=yes",
      "ProtectSystem=strict",
      "ProtectHome=read-only",
      "ProtectControlGroups=yes",
      "ProtectKernelTunables=yes",
      "ProtectKernelModules=yes",
      "ProtectKernelLogs=yes",
      "ProtectClock=yes",
      "ProtectHostname=yes",
      "RestrictNamespaces=yes",
      "RestrictSUIDSGID=yes",
      "RestrictRealtime=yes",
      "LockPersonality=yes",
      "KeyringMode=private",
      "RemoveIPC=yes",
      `PrivateNetwork=${options.sandbox.network === "private" ? "yes" : "no"}`,
      ...nativePathAssignments(
        "InaccessiblePaths",
        options.sandbox.inaccessiblePaths,
      ),
      ...nativePathAssignments(
        "ReadOnlyPaths",
        options.sandbox.readOnlyPaths,
      ),
      ...nativePathAssignments(
        "ReadWritePaths",
        options.sandbox.readWritePaths,
      ),
    );
  }
  return Object.freeze(assignments);
}

export function validateUnitResourcePolicy(value: UnitResourcePolicy): UnitResourcePolicy {
  if (!value || typeof value !== "object") throw new Error("Systemd resource policy is missing");
  integer(value.memoryMaxBytes, "MemoryMax", 16 * 1024 * 1024, 1024 ** 5);
  integer(value.tasksMax, "TasksMax", 1, 65_536);
  integer(value.cpuQuotaPercent, "CPUQuota", 1, 100_000);
  integer(value.cpuWeight, "CPUWeight", 1, 10_000);
  integer(value.ioWeight, "IOWeight", 1, 10_000);
  integer(value.timeoutStopMs, "TimeoutStopSec", 1, 30_000);
  return { ...value };
}

function normalizeCpuAffinity(value: readonly number[]): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4_096) {
    throw new Error("Systemd CPU affinity must contain 1–4096 CPUs");
  }
  const cpus = [...new Set(value)];
  for (const cpu of cpus) integer(cpu, "CPU affinity", 0, 1_048_575);
  cpus.sort((left, right) => left - right);
  return cpus;
}

function policy(
  memoryMaxBytes: number,
  tasksMax: number,
  cpuQuotaPercent: number,
  cpuWeight: number,
  ioWeight: number,
  timeoutStopMs: number,
): Readonly<UnitResourcePolicy> {
  return Object.freeze(validateUnitResourcePolicy({
    memoryMaxBytes,
    tasksMax,
    cpuQuotaPercent,
    cpuWeight,
    ioWeight,
    timeoutStopMs,
  }));
}

function integer(value: number, name: string, minimum: number, maximum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
}

function nativePathAssignments(
  property: "InaccessiblePaths" | "ReadOnlyPaths" | "ReadWritePaths",
  values: readonly string[] | undefined,
): string[] {
  if (!values) return [];
  if (
    !Array.isArray(values)
    || values.length > 64
  ) {
    throw new Error(`${property} has too many paths`);
  }
  return [...new Set(values)].sort().map(value => {
    if (
      typeof value !== "string"
      || !value.startsWith("/")
      || value !== value.replace(/\/+/gu, "/")
      || /[\u0000-\u0020\u007f]/u.test(value)
      || value.split("/").some(part => part === "." || part === "..")
    ) {
      throw new Error(`${property} contains an unsafe path`);
    }
    return `${property}=${value}`;
  });
}
