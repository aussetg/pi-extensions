import { FLOW_NAME_PATTERN } from "../definition/limits.js";
import { stableHash } from "../utils/hashes.js";

export const WORKFLOW_PRESENTATION_LIMITS = Object.freeze({
  groupsPerRun: 64,
  itemsPerGroup: 64,
  titleScalars: 192,
  labelScalars: 2_000,
  manifestBytes: 128 * 1024,
  overviewGroups: 8,
  inlineItems: 6,
} as const);

export type WorkflowPresentationGroupStatus = "active" | "completed" | "failed";
export type WorkflowPresentationItemStatus =
  | "pending"
  | "active"
  | "completed"
  | "failed"
  | "skipped";

export interface WorkflowPresentationItemDefinition {
  key: string;
  label: string;
}

export interface WorkflowPresentationItemState
  extends WorkflowPresentationItemDefinition {
  ordinal: number;
  status: WorkflowPresentationItemStatus;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowPresentationGroupState {
  groupId: string;
  runId: string;
  sourceSite: string;
  occurrence: number;
  manifestHash: string;
  title?: string;
  status: WorkflowPresentationGroupStatus;
  items: readonly WorkflowPresentationItemState[];
  settledCount: number;
  activeOrdinal?: number;
  nextOrdinal?: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface RegisterWorkflowPresentationGroupInput {
  runId: string;
  sourceSite: string;
  occurrence: number;
  title?: string;
  items: readonly WorkflowPresentationItemDefinition[];
  at: string;
}

export interface WorkflowPresentationWindow {
  items: readonly WorkflowPresentationItemState[];
  omittedBefore: number;
  omittedAfter: number;
  settledCount: number;
  totalCount: number;
}

const SOURCE_SITE = /^[a-z][a-z0-9-]{0,127}$/u;
const FORBIDDEN_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

export function registerWorkflowPresentationGroup(
  input: RegisterWorkflowPresentationGroupInput,
  existing?: WorkflowPresentationGroupState,
): WorkflowPresentationGroupState {
  assertRegistration(input);
  const identity = manifestIdentity(input);
  const manifestHash = stableHash(identity);
  const groupId = workflowPresentationGroupId(
    input.runId,
    input.sourceSite,
    input.occurrence,
  );
  if (existing) {
    assertWorkflowPresentationState(existing);
    if (existing.groupId !== groupId || existing.manifestHash !== manifestHash) {
      throw new Error("Workflow presentation group changed its durable manifest");
    }
    return existing;
  }
  return {
    groupId,
    runId: input.runId,
    sourceSite: input.sourceSite,
    occurrence: input.occurrence,
    manifestHash,
    ...(input.title !== undefined ? { title: input.title } : {}),
    status: "active",
    items: input.items.map((item, ordinal) => ({
      key: item.key,
      label: item.label,
      ordinal,
      status: "pending",
      updatedAt: input.at,
    })),
    settledCount: 0,
    ...(input.items.length > 0 ? { nextOrdinal: 0 } : {}),
    createdAt: input.at,
    updatedAt: input.at,
  };
}

export function startWorkflowPresentationItem(
  state: WorkflowPresentationGroupState,
  key: string,
  at: string,
): WorkflowPresentationGroupState {
  assertWorkflowPresentationState(state);
  assertTransitionTime(state, at);
  const ordinal = itemOrdinal(state, key);
  const item = state.items[ordinal]!;
  if (item.status === "skipped") {
    throw new Error(`Skipped presentation item ${key} cannot be entered`);
  }
  if (item.status !== "pending") return state;
  if (state.status !== "active") {
    throw new Error(`Cannot enter pending item ${key} in ${state.status} presentation group`);
  }
  if (state.activeOrdinal !== undefined) {
    throw new Error(`Presentation item ${state.items[state.activeOrdinal]?.key ?? state.activeOrdinal} is already active`);
  }
  if (state.nextOrdinal !== ordinal) {
    throw new Error(`Presentation item ${key} was entered out of manifest order`);
  }
  return {
    ...state,
    items: replaceItem(state.items, ordinal, {
      ...item,
      status: "active",
      updatedAt: at,
    }),
    activeOrdinal: ordinal,
    updatedAt: at,
  };
}

export function settleWorkflowPresentationItem(
  state: WorkflowPresentationGroupState,
  key: string,
  status: Extract<WorkflowPresentationItemStatus, "completed" | "failed">,
  at: string,
): WorkflowPresentationGroupState {
  assertWorkflowPresentationState(state);
  assertTransitionTime(state, at);
  const ordinal = itemOrdinal(state, key);
  const item = state.items[ordinal]!;
  if (item.status === status) return state;
  if (item.status === "completed" || item.status === "failed" || item.status === "skipped") {
    throw new Error(`Presentation item ${key} changed terminal outcome`);
  }
  if (state.status !== "active" || item.status !== "active"
    || state.activeOrdinal !== ordinal) {
    throw new Error(`Presentation item ${key} is not active`);
  }
  const nextOrdinal = ordinal + 1 < state.items.length
    ? ordinal + 1
    : undefined;
  return {
    ...state,
    items: replaceItem(state.items, ordinal, {
      ...item,
      status,
      updatedAt: at,
      endedAt: at,
    }),
    settledCount: state.settledCount + 1,
    ...withoutActiveAndNext(nextOrdinal),
    updatedAt: at,
  };
}

export function settleWorkflowPresentationGroup(
  state: WorkflowPresentationGroupState,
  status: Exclude<WorkflowPresentationGroupStatus, "active">,
  at: string,
): WorkflowPresentationGroupState {
  assertWorkflowPresentationState(state);
  assertTransitionTime(state, at);
  if (state.status === status) return state;
  if (state.status !== "active") {
    throw new Error("Workflow presentation group changed terminal outcome");
  }
  if (status === "completed" && state.activeOrdinal !== undefined) {
    throw new Error("A completed presentation group cannot retain an active item");
  }
  let newlySettled = 0;
  const items = state.items.map(item => {
    if (item.status === "pending") {
      newlySettled++;
      return { ...item, status: "skipped" as const, updatedAt: at, endedAt: at };
    }
    if (item.status === "active") {
      newlySettled++;
      return { ...item, status: "failed" as const, updatedAt: at, endedAt: at };
    }
    return item;
  });
  return {
    ...state,
    status,
    items,
    settledCount: state.settledCount + newlySettled,
    activeOrdinal: undefined,
    nextOrdinal: undefined,
    updatedAt: at,
    endedAt: at,
  };
}

export function selectWorkflowPresentationWindow(
  state: WorkflowPresentationGroupState,
  limit = WORKFLOW_PRESENTATION_LIMITS.inlineItems,
): WorkflowPresentationWindow {
  assertWorkflowPresentationState(state);
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup) {
    throw new TypeError("Invalid workflow presentation window limit");
  }
  const totalCount = state.items.length;
  if (totalCount <= limit) {
    return {
      items: state.items,
      omittedBefore: 0,
      omittedAfter: 0,
      settledCount: state.settledCount,
      totalCount,
    };
  }
  const anchor = state.activeOrdinal
    ?? state.nextOrdinal
    ?? totalCount - 1;
  const preferredBefore = Math.min(2, limit - 1);
  const start = Math.max(
    0,
    Math.min(anchor - preferredBefore, totalCount - limit),
  );
  const end = start + limit;
  return {
    items: state.items.slice(start, end),
    omittedBefore: start,
    omittedAfter: totalCount - end,
    settledCount: state.settledCount,
    totalCount,
  };
}

export function workflowPresentationGroupId(
  runId: string,
  sourceSite: string,
  occurrence: number,
): string {
  return `presentation_${stableHash({
    runId,
    sourceSite,
    occurrence,
  }).slice(7, 39)}`;
}

export function assertWorkflowPresentationState(
  state: WorkflowPresentationGroupState,
): void {
  assertIdentifier(state.runId, "workflow presentation run ID");
  if (!SOURCE_SITE.test(state.sourceSite)) {
    throw new TypeError("Invalid workflow presentation source site");
  }
  if (!Number.isSafeInteger(state.occurrence) || state.occurrence < 0) {
    throw new TypeError("Invalid workflow presentation occurrence");
  }
  if (state.title !== undefined) {
    assertDisplayText(
      state.title,
      "workflow presentation title",
      WORKFLOW_PRESENTATION_LIMITS.titleScalars,
    );
  }
  if (!new Set<WorkflowPresentationGroupStatus>([
    "active",
    "completed",
    "failed",
  ]).has(state.status)) {
    throw new Error("Workflow presentation state has invalid group status");
  }
  const expectedGroupId = workflowPresentationGroupId(
    state.runId,
    state.sourceSite,
    state.occurrence,
  );
  const expectedManifestHash = stableHash({
    runId: state.runId,
    sourceSite: state.sourceSite,
    occurrence: state.occurrence,
    title: state.title ?? null,
    items: state.items.map(item => ({ key: item.key, label: item.label })),
  });
  if (state.groupId !== expectedGroupId
    || state.manifestHash !== expectedManifestHash) {
    throw new Error("Workflow presentation state has invalid durable identity");
  }
  if (Buffer.byteLength(JSON.stringify({
    runId: state.runId,
    sourceSite: state.sourceSite,
    occurrence: state.occurrence,
    title: state.title ?? null,
    items: state.items.map(item => ({ key: item.key, label: item.label })),
  }), "utf8") > WORKFLOW_PRESENTATION_LIMITS.manifestBytes) {
    throw new Error("Workflow presentation state has an oversized manifest");
  }
  assertIsoDate(state.createdAt, "workflow presentation creation time");
  assertIsoDate(state.updatedAt, "workflow presentation update time");
  if (state.updatedAt < state.createdAt) {
    throw new Error("Workflow presentation update precedes creation");
  }
  if (state.endedAt !== undefined) {
    assertIsoDate(state.endedAt, "workflow presentation end time");
    if (state.endedAt < state.updatedAt) {
      throw new Error("Workflow presentation end precedes its update");
    }
  }
  if (state.items.length > WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup) {
    throw new Error("Workflow presentation state has too many items");
  }
  let activeOrdinal: number | undefined;
  let settledCount = 0;
  let firstPending: number | undefined;
  let unsettledStarted = false;
  const keys = new Set<string>();
  for (let ordinal = 0; ordinal < state.items.length; ordinal++) {
    const item = state.items[ordinal]!;
    if (item.ordinal !== ordinal || !FLOW_NAME_PATTERN.test(item.key)
      || keys.has(item.key)) {
      throw new Error("Workflow presentation state has invalid item identity");
    }
    keys.add(item.key);
    assertDisplayText(
      item.label,
      "workflow presentation item label",
      WORKFLOW_PRESENTATION_LIMITS.labelScalars,
    );
    if (!new Set<WorkflowPresentationItemStatus>([
      "pending",
      "active",
      "completed",
      "failed",
      "skipped",
    ]).has(item.status)) {
      throw new Error("Workflow presentation state has invalid item status");
    }
    assertIsoDate(item.updatedAt, "workflow presentation item update time");
    if (item.updatedAt < state.createdAt) {
      throw new Error("Workflow presentation item update precedes group creation");
    }
    if (item.status === "active") {
      if (firstPending !== undefined) {
        throw new Error(
          "Workflow presentation state has pending work before its active item",
        );
      }
      if (activeOrdinal !== undefined) {
        throw new Error("Workflow presentation state has multiple active items");
      }
      activeOrdinal = ordinal;
      unsettledStarted = true;
    } else if (item.status === "pending") {
      firstPending ??= ordinal;
      unsettledStarted = true;
    } else {
      if (unsettledStarted) {
        throw new Error(
          "Workflow presentation state has settled work after unsettled work",
        );
      }
      if (state.status === "active" && item.status === "skipped") {
        throw new Error(
          "Active workflow presentation state contains a skipped item",
        );
      }
      settledCount++;
    }
    if ((item.status === "pending" || item.status === "active")
      !== (item.endedAt === undefined)) {
      throw new Error("Workflow presentation item has invalid terminal fields");
    }
    if (item.endedAt !== undefined) {
      assertIsoDate(item.endedAt, "workflow presentation item end time");
      if (item.endedAt < item.updatedAt) {
        throw new Error("Workflow presentation item end precedes its update");
      }
    }
  }
  const expectedNext = activeOrdinal ?? firstPending;
  if (state.activeOrdinal !== activeOrdinal
    || state.nextOrdinal !== expectedNext
    || state.settledCount !== settledCount) {
    throw new Error("Workflow presentation state has invalid progress counters");
  }
  if (state.status === "active") {
    if (state.endedAt !== undefined) {
      throw new Error("Active workflow presentation state has an end time");
    }
  } else if (state.endedAt === undefined || activeOrdinal !== undefined
    || firstPending !== undefined || settledCount !== state.items.length) {
    throw new Error("Terminal workflow presentation state is not fully settled");
  }
}

function manifestIdentity(
  input: RegisterWorkflowPresentationGroupInput,
): Record<string, unknown> {
  return {
    runId: input.runId,
    sourceSite: input.sourceSite,
    occurrence: input.occurrence,
    title: input.title ?? null,
    items: input.items.map(item => ({ key: item.key, label: item.label })),
  };
}

function assertRegistration(input: RegisterWorkflowPresentationGroupInput): void {
  assertIdentifier(input.runId, "workflow presentation run ID");
  if (!SOURCE_SITE.test(input.sourceSite)) {
    throw new TypeError("Invalid workflow presentation source site");
  }
  if (!Number.isSafeInteger(input.occurrence) || input.occurrence < 0) {
    throw new TypeError("Invalid workflow presentation occurrence");
  }
  assertIsoDate(input.at, "workflow presentation registration time");
  if (input.title !== undefined) {
    assertDisplayText(
      input.title,
      "workflow presentation title",
      WORKFLOW_PRESENTATION_LIMITS.titleScalars,
    );
  }
  if (!Array.isArray(input.items)
    || input.items.length > WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup) {
    throw new TypeError("Invalid workflow presentation item count");
  }
  const keys = new Set<string>();
  for (const item of input.items) {
    if (!item || typeof item !== "object" || !FLOW_NAME_PATTERN.test(item.key)) {
      throw new TypeError("Invalid workflow presentation item key");
    }
    if (keys.has(item.key)) {
      throw new TypeError(`Duplicate workflow presentation item key ${item.key}`);
    }
    keys.add(item.key);
    assertDisplayText(
      item.label,
      "workflow presentation item label",
      WORKFLOW_PRESENTATION_LIMITS.labelScalars,
    );
  }
  const bytes = Buffer.byteLength(JSON.stringify(manifestIdentity(input)), "utf8");
  if (bytes > WORKFLOW_PRESENTATION_LIMITS.manifestBytes) {
    throw new TypeError("Workflow presentation manifest is too large");
  }
}

function assertDisplayText(
  value: string,
  label: string,
  maximumScalars: number,
): void {
  if (typeof value !== "string" || value.length === 0
    || Array.from(value).length > maximumScalars
    || FORBIDDEN_DISPLAY.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertIdentifier(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 256
    || !/^[A-Za-z0-9][A-Za-z0-9._:@/+~-]*$/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertIsoDate(value: string, label: string): void {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertTransitionTime(
  state: WorkflowPresentationGroupState,
  at: string,
): void {
  assertIsoDate(at, "workflow presentation transition time");
  if (at < state.updatedAt) {
    throw new TypeError("Workflow presentation transition time moved backwards");
  }
}

function itemOrdinal(
  state: WorkflowPresentationGroupState,
  key: string,
): number {
  if (!FLOW_NAME_PATTERN.test(key)) {
    throw new TypeError("Invalid workflow presentation item key");
  }
  const ordinal = state.items.findIndex(item => item.key === key);
  if (ordinal < 0) {
    throw new Error(`Unknown workflow presentation item ${key}`);
  }
  return ordinal;
}

function replaceItem(
  items: readonly WorkflowPresentationItemState[],
  ordinal: number,
  replacement: WorkflowPresentationItemState,
): readonly WorkflowPresentationItemState[] {
  return [
    ...items.slice(0, ordinal),
    replacement,
    ...items.slice(ordinal + 1),
  ];
}

function withoutActiveAndNext(
  nextOrdinal: number | undefined,
): Pick<WorkflowPresentationGroupState, "activeOrdinal" | "nextOrdinal"> {
  return {
    activeOrdinal: undefined,
    nextOrdinal,
  };
}
