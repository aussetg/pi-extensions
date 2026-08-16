import { FLOW_NAME_PATTERN } from "../definition/limits.js";
import { stableHash } from "../utils/hashes.js";

export const WORKFLOW_WORKLIST_LIMITS = Object.freeze({
  worklistsPerRun: 64,
  itemsPerWorklist: 64,
  titleScalars: 192,
  labelScalars: 2_000,
  manifestBytes: 128 * 1024,
  windowItems: 6,
} as const);

export type WorkflowWorklistStatus = "active" | "completed" | "failed";
export type WorkflowWorklistItemStatus =
  | "pending"
  | "active"
  | "completed"
  | "failed"
  | "skipped";

export interface WorkflowWorklistItemDefinition {
  key: string;
  label: string;
}

export interface WorkflowWorklistItemState
  extends WorkflowWorklistItemDefinition {
  ordinal: number;
  status: WorkflowWorklistItemStatus;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowWorklistState {
  worklistId: string;
  runId: string;
  sourceSite: string;
  occurrence: number;
  manifestHash: string;
  title?: string;
  status: WorkflowWorklistStatus;
  items: readonly WorkflowWorklistItemState[];
  settledCount: number;
  activeOrdinal?: number;
  nextOrdinal?: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface RegisterWorkflowWorklistInput {
  runId: string;
  sourceSite: string;
  occurrence: number;
  title?: string;
  items: readonly WorkflowWorklistItemDefinition[];
  at: string;
}

export interface WorkflowWorklistWindow {
  items: readonly WorkflowWorklistItemState[];
  omittedBefore: number;
  omittedAfter: number;
  settledCount: number;
  totalCount: number;
}

const SOURCE_SITE = /^[a-z][a-z0-9-]{0,127}$/u;
const FORBIDDEN_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

export function registerWorkflowWorklist(
  input: RegisterWorkflowWorklistInput,
  existing?: WorkflowWorklistState,
): WorkflowWorklistState {
  assertRegistration(input);
  const identity = manifestIdentity(input);
  const manifestHash = stableHash(identity);
  const worklistId = workflowWorklistId(
    input.runId,
    input.sourceSite,
    input.occurrence,
  );
  if (existing) {
    assertWorkflowWorklistState(existing);
    if (existing.worklistId !== worklistId || existing.manifestHash !== manifestHash) {
      throw new Error("Workflow worklist changed its durable manifest");
    }
    return existing;
  }
  return {
    worklistId,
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

export function startWorkflowWorklistItem(
  state: WorkflowWorklistState,
  key: string,
  at: string,
): WorkflowWorklistState {
  assertWorkflowWorklistState(state);
  assertTransitionTime(state, at);
  const ordinal = itemOrdinal(state, key);
  const item = state.items[ordinal]!;
  if (item.status === "skipped") {
    throw new Error(`Skipped worklist item ${key} cannot be entered`);
  }
  if (item.status !== "pending") return state;
  if (state.status !== "active") {
    throw new Error(`Cannot enter pending item ${key} in ${state.status} worklist`);
  }
  if (state.activeOrdinal !== undefined) {
    throw new Error(`Worklist item ${state.items[state.activeOrdinal]?.key ?? state.activeOrdinal} is already active`);
  }
  if (state.nextOrdinal !== ordinal) {
    throw new Error(`Worklist item ${key} was entered out of manifest order`);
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

export function settleWorkflowWorklistItem(
  state: WorkflowWorklistState,
  key: string,
  status: Extract<WorkflowWorklistItemStatus, "completed" | "failed">,
  at: string,
): WorkflowWorklistState {
  assertWorkflowWorklistState(state);
  assertTransitionTime(state, at);
  const ordinal = itemOrdinal(state, key);
  const item = state.items[ordinal]!;
  if (item.status === status) return state;
  if (item.status === "completed" || item.status === "failed" || item.status === "skipped") {
    throw new Error(`Worklist item ${key} changed terminal outcome`);
  }
  if (state.status !== "active" || item.status !== "active"
    || state.activeOrdinal !== ordinal) {
    throw new Error(`Worklist item ${key} is not active`);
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

export function settleWorkflowWorklist(
  state: WorkflowWorklistState,
  status: Exclude<WorkflowWorklistStatus, "active">,
  at: string,
): WorkflowWorklistState {
  assertWorkflowWorklistState(state);
  assertTransitionTime(state, at);
  if (state.status === status) return state;
  if (state.status !== "active") {
    throw new Error("Workflow worklist changed terminal outcome");
  }
  if (status === "completed" && state.activeOrdinal !== undefined) {
    throw new Error("A completed worklist cannot retain an active item");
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

export function selectWorkflowWorklistWindow(
  state: WorkflowWorklistState,
  limit = WORKFLOW_WORKLIST_LIMITS.windowItems,
): WorkflowWorklistWindow {
  assertWorkflowWorklistState(state);
  if (!Number.isSafeInteger(limit) || limit < 1
    || limit > WORKFLOW_WORKLIST_LIMITS.itemsPerWorklist) {
    throw new TypeError("Invalid workflow worklist window limit");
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

export function workflowWorklistId(
  runId: string,
  sourceSite: string,
  occurrence: number,
): string {
  return `worklist_${stableHash({
    runId,
    sourceSite,
    occurrence,
  }).slice(7, 39)}`;
}

export function assertWorkflowWorklistState(
  state: WorkflowWorklistState,
): void {
  assertIdentifier(state.runId, "workflow worklist run ID");
  if (!SOURCE_SITE.test(state.sourceSite)) {
    throw new TypeError("Invalid workflow worklist source site");
  }
  if (!Number.isSafeInteger(state.occurrence) || state.occurrence < 0) {
    throw new TypeError("Invalid workflow worklist occurrence");
  }
  if (state.title !== undefined) {
    assertDisplayText(
      state.title,
      "workflow worklist title",
      WORKFLOW_WORKLIST_LIMITS.titleScalars,
    );
  }
  if (!new Set<WorkflowWorklistStatus>([
    "active",
    "completed",
    "failed",
  ]).has(state.status)) {
    throw new Error("Workflow worklist state has invalid status");
  }
  const expectedWorklistId = workflowWorklistId(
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
  if (state.worklistId !== expectedWorklistId
    || state.manifestHash !== expectedManifestHash) {
    throw new Error("Workflow worklist state has invalid durable identity");
  }
  if (Buffer.byteLength(JSON.stringify({
    runId: state.runId,
    sourceSite: state.sourceSite,
    occurrence: state.occurrence,
    title: state.title ?? null,
    items: state.items.map(item => ({ key: item.key, label: item.label })),
  }), "utf8") > WORKFLOW_WORKLIST_LIMITS.manifestBytes) {
    throw new Error("Workflow worklist state has an oversized manifest");
  }
  assertIsoDate(state.createdAt, "workflow worklist creation time");
  assertIsoDate(state.updatedAt, "workflow worklist update time");
  if (state.updatedAt < state.createdAt) {
    throw new Error("Workflow worklist update precedes creation");
  }
  if (state.endedAt !== undefined) {
    assertIsoDate(state.endedAt, "workflow worklist end time");
    if (state.endedAt < state.updatedAt) {
      throw new Error("Workflow worklist end precedes its update");
    }
  }
  if (state.items.length > WORKFLOW_WORKLIST_LIMITS.itemsPerWorklist) {
    throw new Error("Workflow worklist state has too many items");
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
      throw new Error("Workflow worklist state has invalid item identity");
    }
    keys.add(item.key);
    assertDisplayText(
      item.label,
      "workflow worklist item label",
      WORKFLOW_WORKLIST_LIMITS.labelScalars,
    );
    if (!new Set<WorkflowWorklistItemStatus>([
      "pending",
      "active",
      "completed",
      "failed",
      "skipped",
    ]).has(item.status)) {
      throw new Error("Workflow worklist state has invalid item status");
    }
    assertIsoDate(item.updatedAt, "workflow worklist item update time");
    if (item.updatedAt < state.createdAt) {
      throw new Error("Workflow worklist item update precedes worklist creation");
    }
    if (item.status === "active") {
      if (firstPending !== undefined) {
        throw new Error(
          "Workflow worklist state has pending work before its active item",
        );
      }
      if (activeOrdinal !== undefined) {
        throw new Error("Workflow worklist state has multiple active items");
      }
      activeOrdinal = ordinal;
      unsettledStarted = true;
    } else if (item.status === "pending") {
      firstPending ??= ordinal;
      unsettledStarted = true;
    } else {
      if (unsettledStarted) {
        throw new Error(
          "Workflow worklist state has settled work after unsettled work",
        );
      }
      if (state.status === "active" && item.status === "skipped") {
        throw new Error(
          "Active workflow worklist state contains a skipped item",
        );
      }
      settledCount++;
    }
    if ((item.status === "pending" || item.status === "active")
      !== (item.endedAt === undefined)) {
      throw new Error("Workflow worklist item has invalid terminal fields");
    }
    if (item.endedAt !== undefined) {
      assertIsoDate(item.endedAt, "workflow worklist item end time");
      if (item.endedAt < item.updatedAt) {
        throw new Error("Workflow worklist item end precedes its update");
      }
    }
  }
  const expectedNext = activeOrdinal ?? firstPending;
  if (state.activeOrdinal !== activeOrdinal
    || state.nextOrdinal !== expectedNext
    || state.settledCount !== settledCount) {
    throw new Error("Workflow worklist state has invalid progress counters");
  }
  if (state.status === "active") {
    if (state.endedAt !== undefined) {
      throw new Error("Active workflow worklist state has an end time");
    }
  } else if (state.endedAt === undefined || activeOrdinal !== undefined
    || firstPending !== undefined || settledCount !== state.items.length) {
    throw new Error("Terminal workflow worklist state is not fully settled");
  }
}

function manifestIdentity(
  input: RegisterWorkflowWorklistInput,
): Record<string, unknown> {
  return {
    runId: input.runId,
    sourceSite: input.sourceSite,
    occurrence: input.occurrence,
    title: input.title ?? null,
    items: input.items.map(item => ({ key: item.key, label: item.label })),
  };
}

function assertRegistration(input: RegisterWorkflowWorklistInput): void {
  assertIdentifier(input.runId, "workflow worklist run ID");
  if (!SOURCE_SITE.test(input.sourceSite)) {
    throw new TypeError("Invalid workflow worklist source site");
  }
  if (!Number.isSafeInteger(input.occurrence) || input.occurrence < 0) {
    throw new TypeError("Invalid workflow worklist occurrence");
  }
  assertIsoDate(input.at, "workflow worklist registration time");
  if (input.title !== undefined) {
    assertDisplayText(
      input.title,
      "workflow worklist title",
      WORKFLOW_WORKLIST_LIMITS.titleScalars,
    );
  }
  if (!Array.isArray(input.items)
    || input.items.length > WORKFLOW_WORKLIST_LIMITS.itemsPerWorklist) {
    throw new TypeError("Invalid workflow worklist item count");
  }
  const keys = new Set<string>();
  for (const item of input.items) {
    if (!item || typeof item !== "object" || !FLOW_NAME_PATTERN.test(item.key)) {
      throw new TypeError("Invalid workflow worklist item key");
    }
    if (keys.has(item.key)) {
      throw new TypeError(`Duplicate workflow worklist item key ${item.key}`);
    }
    keys.add(item.key);
    assertDisplayText(
      item.label,
      "workflow worklist item label",
      WORKFLOW_WORKLIST_LIMITS.labelScalars,
    );
  }
  const bytes = Buffer.byteLength(JSON.stringify(manifestIdentity(input)), "utf8");
  if (bytes > WORKFLOW_WORKLIST_LIMITS.manifestBytes) {
    throw new TypeError("Workflow worklist manifest is too large");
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
  state: WorkflowWorklistState,
  at: string,
): void {
  assertIsoDate(at, "workflow worklist transition time");
  if (at < state.updatedAt) {
    throw new TypeError("Workflow worklist transition time moved backwards");
  }
}

function itemOrdinal(
  state: WorkflowWorklistState,
  key: string,
): number {
  if (!FLOW_NAME_PATTERN.test(key)) {
    throw new TypeError("Invalid workflow worklist item key");
  }
  const ordinal = state.items.findIndex(item => item.key === key);
  if (ordinal < 0) {
    throw new Error(`Unknown workflow worklist item ${key}`);
  }
  return ordinal;
}

function replaceItem(
  items: readonly WorkflowWorklistItemState[],
  ordinal: number,
  replacement: WorkflowWorklistItemState,
): readonly WorkflowWorklistItemState[] {
  return [
    ...items.slice(0, ordinal),
    replacement,
    ...items.slice(ordinal + 1),
  ];
}

function withoutActiveAndNext(
  nextOrdinal: number | undefined,
): Pick<WorkflowWorklistState, "activeOrdinal" | "nextOrdinal"> {
  return {
    activeOrdinal: undefined,
    nextOrdinal,
  };
}
