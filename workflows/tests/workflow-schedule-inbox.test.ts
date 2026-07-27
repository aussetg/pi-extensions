import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowScheduleInboxDatabase,
} from "../src/inbox/database.js";

const roots: string[] = [];
const PROJECT = "/projects/inbox-fixture";
const SCHEDULE_ID =
  "schedule_0123456789abcdef0123456789abcdef" as const;
const OCCURRENCE_ID =
  "occurrence_0123456789abcdef0123456789abcdef" as const;
const RUN_ID = "flow_0123456789abcdef0123456789abcdef";
const DEFINITION_HASH = `sha256:${"a".repeat(64)}`;

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("durable workflow schedule inbox", () => {
  it("deduplicates content-addressed attention and persists disposition", async () => {
    const root = await temporaryRoot();
    const database = await WorkflowScheduleInboxDatabase.open(root);
    const input = {
      projectRoot: PROJECT,
      kind: "run-completed" as const,
      scheduleId: SCHEDULE_ID,
      definitionHash: DEFINITION_HASH,
      occurrenceId: OCCURRENCE_ID,
      runId: RUN_ID,
      workflowId: "user:fixture" as const,
      workflowName: "fixture",
      summary: "Scheduled workflow fixture ended completed",
      details: { status: "completed", resultAvailable: true },
      sourceAt: "2027-01-01T00:00:00.000Z",
    };

    const first = database.record(input);
    const duplicate = database.record(input);
    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(first.attention.attentionId).toMatch(
      /^attention_[a-f0-9]{64}$/u,
    );
    expect(database.list(PROJECT)).toEqual([first.attention]);
    expect(database.list("/projects/other")).toEqual([]);
    expect(database.counts(PROJECT)).toEqual({
      unread: 1,
      seen: 0,
      cleared: 0,
    });

    expect(database.acknowledge(
      PROJECT,
      first.attention.attentionId.slice("attention_".length, 24),
      "2027-01-01T00:01:00.000Z",
    )).toBe(1);
    expect(database.list(PROJECT)).toEqual([]);
    expect(database.list(PROJECT, { includeSeen: true })[0]).toMatchObject({
      attentionId: first.attention.attentionId,
      seenAt: "2027-01-01T00:01:00.000Z",
    });
    expect(database.clear(
      PROJECT,
      first.attention.attentionId,
      "2027-01-01T00:02:00.000Z",
    )).toBe(1);
    expect(database.counts(PROJECT)).toEqual({
      unread: 0,
      seen: 0,
      cleared: 1,
    });
    database.validateIntegrity();
    database.close();

    const reopened = await WorkflowScheduleInboxDatabase.open(root);
    try {
      reopened.validateIntegrity();
      expect(reopened.resolve(
        PROJECT,
        first.attention.attentionId,
      )).toMatchObject({
        seenAt: "2027-01-01T00:01:00.000Z",
        clearedAt: "2027-01-01T00:02:00.000Z",
      });
    } finally {
      reopened.close();
    }
  });

  it("rejects unsafe storage and cross-project references", async () => {
    const root = await temporaryRoot();
    const database = await WorkflowScheduleInboxDatabase.open(root);
    const attention = database.record({
      projectRoot: PROJECT,
      kind: "occurrence-skipped",
      scheduleId: SCHEDULE_ID,
      definitionHash: DEFINITION_HASH,
      occurrenceId: OCCURRENCE_ID,
      summary: "A prior scheduled run is still active",
      details: { reason: { code: "overlap" } },
      sourceAt: "2027-01-01T00:00:00.000Z",
    }).attention;
    expect(() => database.resolve(
      "/projects/other",
      attention.attentionId,
    )).toThrow(/unknown/iu);
    database.close();

    const link = `${root}-link`;
    roots.push(link);
    await fs.promises.symlink(root, link);
    await expect(WorkflowScheduleInboxDatabase.open(link))
      .rejects.toThrow(/unsafe/iu);
  });
});

async function temporaryRoot(): Promise<string> {
  const parent = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-schedule-inbox-"),
  );
  roots.push(parent);
  return path.join(parent, "inbox");
}
