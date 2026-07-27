import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION,
  normalizeWorkflowScheduleChallenge,
} from "./contracts.js";
import type {
  WorkflowScheduleDeleteChallengeBody,
  WorkflowScheduleId,
} from "./types.js";

const INTENT_BYTES = 64 * 1024;
const INTENT_NAME = /^(schedule_[a-f0-9]{32})\.deleting\.json$/u;

export interface WorkflowScheduleDeletionIntentBody {
  formatVersion: typeof WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION;
  challenge: WorkflowScheduleDeleteChallengeBody & {
    challengeHash: string;
  };
}

export interface WorkflowScheduleDeletionIntent
  extends WorkflowScheduleDeletionIntentBody {
  intentHash: string;
}

export interface WorkflowScheduleDeletionIntentEntry {
  scheduleId: WorkflowScheduleId;
  intent?: WorkflowScheduleDeletionIntent;
  error?: string;
}

export function workflowScheduleDeletionIntentPath(
  scheduleRootInput: string,
  scheduleId: WorkflowScheduleId,
): string {
  return path.join(
    path.resolve(scheduleRootInput),
    `${scheduleId}.deleting.json`,
  );
}

export function workflowScheduleDeletionIntentFor(
  challengeInput: WorkflowScheduleDeleteChallengeBody & {
    challengeHash: string;
  },
): WorkflowScheduleDeletionIntent {
  const challenge = normalizeWorkflowScheduleChallenge(challengeInput);
  if (challenge.action !== "delete") {
    throw new TypeError(
      "Workflow schedule deletion intent requires a deletion challenge",
    );
  }
  const body: WorkflowScheduleDeletionIntentBody = {
    formatVersion: WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION,
    challenge,
  };
  return Object.freeze({
    ...body,
    intentHash: stableHash(body),
  });
}

export async function readWorkflowScheduleDeletionIntent(
  file: string,
): Promise<WorkflowScheduleDeletionIntent | undefined> {
  let source: string;
  try {
    source = await readBoundedTextFile(file, INTENT_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("Workflow schedule deletion intent is not JSON");
  }
  if (source !== `${stableJson(value)}\n`) {
    throw new Error("Workflow schedule deletion intent is not canonical");
  }
  return normalizeWorkflowScheduleDeletionIntent(value);
}

export async function writeWorkflowScheduleDeletionIntent(
  file: string,
  intentInput: WorkflowScheduleDeletionIntent,
): Promise<void> {
  const intent = normalizeWorkflowScheduleDeletionIntent(intentInput);
  const existing = await readWorkflowScheduleDeletionIntent(file);
  if (existing) {
    if (stableJson(existing) !== stableJson(intent)) {
      throw new Error(
        "Another workflow schedule deletion intent already exists",
      );
    }
    return;
  }
  await atomicWrite(file, `${stableJson(intent)}\n`);
}

export async function clearWorkflowScheduleDeletionIntent(
  file: string,
  intentHash: string,
): Promise<void> {
  const existing = await readWorkflowScheduleDeletionIntent(file);
  if (!existing) return;
  if (existing.intentHash !== intentHash) {
    throw new Error("Workflow schedule deletion intent changed");
  }
  await fs.promises.rm(file);
  await syncDirectory(path.dirname(file));
}

export async function listWorkflowScheduleDeletionIntents(
  scheduleRootInput: string,
): Promise<WorkflowScheduleDeletionIntentEntry[]> {
  const scheduleRoot = path.resolve(scheduleRootInput);
  let root: fs.Stats;
  try {
    root = await fs.promises.lstat(scheduleRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error("Unsafe workflow schedule root");
  }
  const entries = await fs.promises.readdir(scheduleRoot, {
    withFileTypes: true,
  });
  const result: WorkflowScheduleDeletionIntentEntry[] = [];
  for (const entry of entries
    .filter(value => value.name.endsWith(".deleting.json"))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const match = INTENT_NAME.exec(entry.name);
    if (!match) {
      throw new Error(
        `Unsafe workflow schedule deletion intent ${entry.name}`,
      );
    }
    const scheduleId = match[1] as WorkflowScheduleId;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      result.push({
        scheduleId,
        error: "Unsafe workflow schedule deletion intent",
      });
      continue;
    }
    try {
      const intent = await readWorkflowScheduleDeletionIntent(
        path.join(scheduleRoot, entry.name),
      );
      if (!intent
        || intent.challenge.scheduleId !== scheduleId) {
        throw new Error(
          `Workflow schedule deletion intent ${entry.name} has another identity`,
        );
      }
      result.push({ scheduleId, intent });
    } catch (error) {
      result.push({
        scheduleId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

export function normalizeWorkflowScheduleDeletionIntent(
  value: unknown,
): WorkflowScheduleDeletionIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workflow schedule deletion intent must be an object");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (stableJson(keys) !== stableJson([
    "challenge",
    "formatVersion",
    "intentHash",
  ])) {
    throw new TypeError(
      "Workflow schedule deletion intent has unexpected fields",
    );
  }
  if (record.formatVersion
    !== WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION
    || typeof record.intentHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(record.intentHash)) {
    throw new TypeError("Workflow schedule deletion intent is invalid");
  }
  const challenge = normalizeWorkflowScheduleChallenge(record.challenge);
  if (challenge.action !== "delete") {
    throw new TypeError(
      "Workflow schedule deletion intent has another action",
    );
  }
  const body: WorkflowScheduleDeletionIntentBody = {
    formatVersion: WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION,
    challenge,
  };
  if (stableHash(body) !== record.intentHash) {
    throw new TypeError("Workflow schedule deletion intent hash is corrupt");
  }
  return Object.freeze({
    ...body,
    intentHash: record.intentHash,
  });
}

async function atomicWrite(file: string, contents: string): Promise<void> {
  const directory = path.dirname(file);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await fs.promises.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await fs.promises.rename(temporary, file);
    await syncDirectory(directory);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(
    directory,
    fs.constants.O_RDONLY,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
