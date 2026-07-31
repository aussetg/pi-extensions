import { describe, expect, it } from "vitest";
import {
  registerWorkflowPresentationGroup,
  selectWorkflowPresentationWindow,
  settleWorkflowPresentationGroup,
  settleWorkflowPresentationItem,
  startWorkflowPresentationItem,
  WORKFLOW_PRESENTATION_LIMITS,
  type WorkflowPresentationGroupState,
} from "../src/runtime/presentation-contract.js";

const TIMES = Array.from(
  { length: 20 },
  (_, index) => `2026-08-01T12:00:${String(index).padStart(2, "0")}.000Z`,
);

describe("workflow unrolled-presentation contract", () => {
  it("registers the complete manifest before work starts", () => {
    const state = group(["inspect", "implement", "verify"]);

    expect(state).toMatchObject({
      groupId: expect.stringMatching(/^presentation_[a-f0-9]{32}$/u),
      sourceSite: "site-000004",
      occurrence: 0,
      title: "Plan r1",
      status: "active",
      settledCount: 0,
      nextOrdinal: 0,
    });
    expect(state.items).toEqual([
      item(0, "inspect", "pending", TIMES[0]!),
      item(1, "implement", "pending", TIMES[0]!),
      item(2, "verify", "pending", TIMES[0]!),
    ]);
  });

  it("moves items monotonically in manifest order and skips an early-return tail", () => {
    let state = group(["inspect", "implement", "verify"]);
    state = startWorkflowPresentationItem(state, "inspect", TIMES[1]!);
    expect(state).toMatchObject({ activeOrdinal: 0, nextOrdinal: 0 });
    expect(state.items[0]?.status).toBe("active");

    state = settleWorkflowPresentationItem(
      state,
      "inspect",
      "completed",
      TIMES[2]!,
    );
    expect(state).toMatchObject({
      settledCount: 1,
      activeOrdinal: undefined,
      nextOrdinal: 1,
    });

    state = settleWorkflowPresentationGroup(state, "completed", TIMES[3]!);
    expect(state).toMatchObject({
      status: "completed",
      settledCount: 3,
      activeOrdinal: undefined,
      nextOrdinal: undefined,
      endedAt: TIMES[3],
    });
    expect(state.items.map(value => value.status)).toEqual([
      "completed",
      "skipped",
      "skipped",
    ]);
  });

  it("marks the active item failed and untouched items skipped on escaping failure", () => {
    let state = group(["inspect", "implement", "verify"]);
    state = startWorkflowPresentationItem(state, "inspect", TIMES[1]!);
    state = settleWorkflowPresentationItem(state, "inspect", "completed", TIMES[2]!);
    state = startWorkflowPresentationItem(state, "implement", TIMES[3]!);
    state = settleWorkflowPresentationGroup(state, "failed", TIMES[4]!);

    expect(state.status).toBe("failed");
    expect(state.items.map(value => value.status)).toEqual([
      "completed",
      "failed",
      "skipped",
    ]);
    expect(state.settledCount).toBe(3);
  });

  it("allows a caught item failure to remain in a completed group", () => {
    let state = group(["inspect", "implement"]);
    state = startWorkflowPresentationItem(state, "inspect", TIMES[1]!);
    state = settleWorkflowPresentationItem(state, "inspect", "failed", TIMES[2]!);
    state = startWorkflowPresentationItem(state, "implement", TIMES[3]!);
    state = settleWorkflowPresentationItem(state, "implement", "completed", TIMES[4]!);
    state = settleWorkflowPresentationGroup(state, "completed", TIMES[5]!);

    expect(state.status).toBe("completed");
    expect(state.items.map(value => value.status)).toEqual([
      "failed",
      "completed",
    ]);
  });

  it("is idempotent at every durable recovery boundary without regressing state", () => {
    const registered = group(["inspect", "implement"]);
    expect(registerSame(registered)).toBe(registered);

    const active = startWorkflowPresentationItem(
      registered,
      "inspect",
      TIMES[1]!,
    );
    expect(startWorkflowPresentationItem(active, "inspect", TIMES[2]!)).toBe(active);

    const completedItem = settleWorkflowPresentationItem(
      active,
      "inspect",
      "completed",
      TIMES[3]!,
    );
    expect(startWorkflowPresentationItem(
      completedItem,
      "inspect",
      TIMES[4]!,
    )).toBe(completedItem);
    expect(settleWorkflowPresentationItem(
      completedItem,
      "inspect",
      "completed",
      TIMES[4]!,
    )).toBe(completedItem);

    const completedGroup = settleWorkflowPresentationGroup(
      completedItem,
      "completed",
      TIMES[5]!,
    );
    expect(registerSame(completedGroup)).toBe(completedGroup);
    expect(startWorkflowPresentationItem(
      completedGroup,
      "inspect",
      TIMES[6]!,
    )).toBe(completedGroup);
    expect(settleWorkflowPresentationGroup(
      completedGroup,
      "completed",
      TIMES[6]!,
    )).toBe(completedGroup);
  });

  it("fails closed on manifest drift, terminal drift, and out-of-order entry", () => {
    const state = group(["inspect", "implement"]);
    expect(() => registerWorkflowPresentationGroup({
      runId: state.runId,
      sourceSite: state.sourceSite,
      occurrence: state.occurrence,
      title: state.title,
      items: [
        { key: "inspect", label: "Changed inspect" },
        { key: "implement", label: "Implement" },
      ],
      at: TIMES[1]!,
    }, state)).toThrow(/changed its durable manifest/);
    expect(() => startWorkflowPresentationItem(
      state,
      "implement",
      TIMES[1]!,
    )).toThrow(/out of manifest order/);

    const completed = settleWorkflowPresentationGroup(
      state,
      "completed",
      TIMES[2]!,
    );
    expect(() => settleWorkflowPresentationGroup(
      completed,
      "failed",
      TIMES[3]!,
    )).toThrow(/changed terminal outcome/);
  });

  it("rejects duplicate, unsafe, oversized, and over-count manifests", () => {
    expect(() => create(["same", "same"])).toThrow(/Duplicate/);
    expect(() => registerWorkflowPresentationGroup({
      ...input(["inspect"]),
      items: [{ key: "inspect", label: "unsafe\u001b[31m" }],
    })).toThrow(/item label/);
    expect(() => registerWorkflowPresentationGroup({
      ...input(["inspect"]),
      title: "x".repeat(WORKFLOW_PRESENTATION_LIMITS.titleScalars + 1),
    })).toThrow(/title/);
    expect(() => create(Array.from(
      { length: WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup + 1 },
      (_, index) => `point-${index}`,
    ))).toThrow(/item count/);
    expect(() => registerWorkflowPresentationGroup({
      ...input([]),
      items: Array.from(
        { length: WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup },
        (_, index) => ({
          key: `point-${index}`,
          label: "🙂".repeat(WORKFLOW_PRESENTATION_LIMITS.labelScalars),
        }),
      ),
    })).toThrow(/manifest is too large/);
  });

  it("returns every row for a small group", () => {
    const state = group(["inspect", "implement", "verify"]);
    expect(selectWorkflowPresentationWindow(state)).toEqual({
      items: state.items,
      omittedBefore: 0,
      omittedAfter: 0,
      settledCount: 0,
      totalCount: 3,
    });
  });

  it("selects a fixed six-row window around beginning, middle, and terminal anchors", () => {
    let state = group(Array.from({ length: 12 }, (_, index) => `point-${index}`));
    expect(keys(selectWorkflowPresentationWindow(state))).toEqual([
      "point-0",
      "point-1",
      "point-2",
      "point-3",
      "point-4",
      "point-5",
    ]);
    expect(selectWorkflowPresentationWindow(state)).toMatchObject({
      omittedBefore: 0,
      omittedAfter: 6,
    });

    for (let index = 0; index < 7; index++) {
      const key = `point-${index}`;
      state = startWorkflowPresentationItem(state, key, TIMES[index + 1]!);
      state = settleWorkflowPresentationItem(
        state,
        key,
        "completed",
        TIMES[index + 2]!,
      );
    }
    state = startWorkflowPresentationItem(state, "point-7", TIMES[9]!);
    const middle = selectWorkflowPresentationWindow(state);
    expect(keys(middle)).toEqual([
      "point-5",
      "point-6",
      "point-7",
      "point-8",
      "point-9",
      "point-10",
    ]);
    expect(middle).toMatchObject({
      omittedBefore: 5,
      omittedAfter: 1,
      settledCount: 7,
      totalCount: 12,
    });

    state = settleWorkflowPresentationGroup(state, "failed", TIMES[10]!);
    const terminal = selectWorkflowPresentationWindow(state);
    expect(keys(terminal)).toEqual([
      "point-6",
      "point-7",
      "point-8",
      "point-9",
      "point-10",
      "point-11",
    ]);
    expect(terminal).toMatchObject({
      omittedBefore: 6,
      omittedAfter: 0,
      settledCount: 12,
    });
  });

  it("does bounded window work for the maximum admitted manifest", () => {
    let state = group(Array.from(
      { length: WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup },
      (_, index) => `point-${index}`,
    ));
    for (let index = 0; index < 32; index++) {
      const key = `point-${index}`;
      state = startWorkflowPresentationItem(state, key, TIMES[1]!);
      state = settleWorkflowPresentationItem(
        state,
        key,
        "completed",
        TIMES[1]!,
      );
    }
    state = startWorkflowPresentationItem(state, "point-32", TIMES[1]!);

    const selected = selectWorkflowPresentationWindow(state);
    expect(selected.items).toHaveLength(WORKFLOW_PRESENTATION_LIMITS.inlineItems);
    expect(keys(selected)).toEqual([
      "point-30",
      "point-31",
      "point-32",
      "point-33",
      "point-34",
      "point-35",
    ]);
    expect(selected.omittedBefore + selected.items.length + selected.omittedAfter)
      .toBe(WORKFLOW_PRESENTATION_LIMITS.itemsPerGroup);
  });
});

function group(keys: readonly string[]): WorkflowPresentationGroupState {
  return create(keys);
}

function create(keys: readonly string[]): WorkflowPresentationGroupState {
  return registerWorkflowPresentationGroup(input(keys));
}

function input(keys: readonly string[]) {
  return {
    runId: "flow_presentation_contract",
    sourceSite: "site-000004",
    occurrence: 0,
    title: "Plan r1",
    items: keys.map(key => ({
      key,
      label: `${key[0]?.toUpperCase() ?? ""}${key.slice(1)}`,
    })),
    at: TIMES[0]!,
  };
}

function registerSame(
  state: WorkflowPresentationGroupState,
): WorkflowPresentationGroupState {
  return registerWorkflowPresentationGroup({
    runId: state.runId,
    sourceSite: state.sourceSite,
    occurrence: state.occurrence,
    ...(state.title !== undefined ? { title: state.title } : {}),
    items: state.items.map(({ key, label }) => ({ key, label })),
    at: TIMES[10]!,
  }, state);
}

function item(
  ordinal: number,
  key: string,
  status: "pending",
  updatedAt: string,
) {
  return {
    key,
    label: `${key[0]?.toUpperCase() ?? ""}${key.slice(1)}`,
    ordinal,
    status,
    updatedAt,
  };
}

function keys(
  window: ReturnType<typeof selectWorkflowPresentationWindow>,
): string[] {
  return window.items.map(value => value.key);
}
