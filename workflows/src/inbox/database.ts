import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  optionalString,
  requiredNumber,
  requiredString,
  type SqlRow,
} from "../persistence/run-database-codec.js";
import {
  workflowScheduleInboxRoot,
} from "../persistence/paths.js";
import { DatabaseSync } from "../persistence/sqlite.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WORKFLOW_SCHEDULE_INBOX_DATABASE_BUSY_TIMEOUT_MS,
  WORKFLOW_SCHEDULE_INBOX_DATABASE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_INBOX_DATABASE_SQL,
} from "./database-schema.js";
import {
  assertWorkflowScheduleAttentionId,
  createWorkflowScheduleAttention,
  normalizeWorkflowScheduleAttention,
  type WorkflowScheduleAttention,
  type WorkflowScheduleAttentionId,
  type WorkflowScheduleAttentionInput,
} from "./types.js";

export interface WorkflowScheduleInboxListOptions {
  includeSeen?: boolean;
  includeCleared?: boolean;
  limit?: number;
}

export interface WorkflowScheduleInboxCounts {
  unread: number;
  seen: number;
  cleared: number;
}

export interface WorkflowScheduleInboxRecordResult {
  attention: WorkflowScheduleAttention;
  created: boolean;
}

export class WorkflowScheduleInboxDatabase {
  readonly root: string;
  readonly databasePath: string;
  private constructor(
    root: string,
    databasePath: string,
    private readonly database: DatabaseSync,
  ) {
    this.root = root;
    this.databasePath = databasePath;
  }

  static async open(
    rootInput = workflowScheduleInboxRoot(),
  ): Promise<WorkflowScheduleInboxDatabase> {
    const root = path.resolve(rootInput);
    await ensureInboxRoot(root);
    const databasePath = path.join(root, "inbox.sqlite");
    await initializeDatabase(root, databasePath);
    await assertDatabasePath(databasePath);
    const database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });
    try {
      configure(database);
      assertMetadata(database);
      return new WorkflowScheduleInboxDatabase(
        root,
        databasePath,
        database,
      );
    } catch (error) {
      database.close();
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  record(
    input: WorkflowScheduleAttentionInput,
  ): WorkflowScheduleInboxRecordResult {
    const attention = createWorkflowScheduleAttention(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.database.prepare(`
        INSERT OR IGNORE INTO schedule_attention(
          attention_id, format_version, project_root, kind, schedule_id,
          definition_hash, occurrence_id, run_id, interaction_id,
          workflow_id, workflow_name, summary, details_json, source_at,
          seen_at, cleared_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
      `).run(
        attention.attentionId,
        attention.formatVersion,
        attention.projectRoot,
        attention.kind,
        attention.scheduleId,
        attention.definitionHash,
        attention.occurrenceId ?? null,
        attention.runId ?? null,
        attention.interactionId ?? null,
        attention.workflowId ?? null,
        attention.workflowName ?? null,
        attention.summary,
        stableJson(attention.details),
        attention.sourceAt,
      ).changes;
      const stored = this.read(attention.attentionId);
      if (!stored || stableJson(immutable(stored))
        !== stableJson(immutable(attention))) {
        throw new Error(
          "Workflow schedule inbox attention identity conflicts",
        );
      }
      this.database.exec("COMMIT");
      return Object.freeze({
        attention: stored,
        created: Number(changed) === 1,
      });
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the mutation failure.
      }
      throw error;
    }
  }

  read(
    attentionId: WorkflowScheduleAttentionId,
  ): WorkflowScheduleAttention | undefined {
    assertWorkflowScheduleAttentionId(attentionId);
    const row = this.database.prepare(
      "SELECT * FROM schedule_attention WHERE attention_id = ?",
    ).get(attentionId) as SqlRow | undefined;
    return row ? attentionFromRow(row) : undefined;
  }

  list(
    projectRootInput: string,
    options: WorkflowScheduleInboxListOptions = {},
  ): WorkflowScheduleAttention[] {
    const projectRoot = canonicalProjectRoot(projectRootInput);
    const limit = pageLimit(options.limit);
    const conditions = ["project_root = ?"];
    if (!options.includeSeen) conditions.push("seen_at IS NULL");
    if (!options.includeCleared) conditions.push("cleared_at IS NULL");
    const rows = this.database.prepare(`
      SELECT * FROM schedule_attention
      WHERE ${conditions.join(" AND ")}
      ORDER BY source_at DESC, attention_id DESC
      LIMIT ?
    `).all(projectRoot, limit) as SqlRow[];
    return rows.map(attentionFromRow);
  }

  resolve(
    projectRootInput: string,
    reference: string,
  ): WorkflowScheduleAttention {
    const projectRoot = canonicalProjectRoot(projectRootInput);
    if (!/^(?:attention_)?[a-f0-9]{8,64}$/u.test(reference)) {
      throw new TypeError("Invalid workflow schedule inbox reference");
    }
    const exact = reference.startsWith("attention_")
      && reference.length === "attention_".length + 64
      ? this.database.prepare(`
          SELECT * FROM schedule_attention
          WHERE project_root = ? AND attention_id = ?
        `).get(projectRoot, reference) as SqlRow | undefined
      : undefined;
    if (exact) return attentionFromRow(exact);
    const body = reference.startsWith("attention_")
      ? reference.slice("attention_".length)
      : reference;
    const rows = this.database.prepare(`
      SELECT * FROM schedule_attention
      WHERE project_root = ? AND attention_id LIKE ?
      ORDER BY attention_id
      LIMIT 2
    `).all(projectRoot, `attention_${body}%`) as SqlRow[];
    if (rows.length !== 1) {
      throw new Error(
        rows.length > 1
          ? `Ambiguous workflow schedule inbox item ${reference}`
          : `Unknown workflow schedule inbox item ${reference}`,
      );
    }
    return attentionFromRow(rows[0]!);
  }

  acknowledge(
    projectRootInput: string,
    reference: string | "all",
    at: string,
  ): number {
    const projectRoot = canonicalProjectRoot(projectRootInput);
    assertMutationTime(at);
    if (reference === "all") {
      assertNotBeforeLatest(
        this.database,
        projectRoot,
        at,
        "seen_at IS NULL AND cleared_at IS NULL",
      );
      return Number(this.database.prepare(`
        UPDATE schedule_attention SET seen_at = ?
        WHERE project_root = ? AND seen_at IS NULL AND cleared_at IS NULL
      `).run(at, projectRoot).changes);
    }
    const attention = this.resolve(projectRoot, reference);
    if (attention.seenAt) return 0;
    assertAtOrAfter(at, attention.sourceAt);
    return Number(this.database.prepare(`
      UPDATE schedule_attention SET seen_at = ?
      WHERE attention_id = ? AND seen_at IS NULL
    `).run(at, attention.attentionId).changes);
  }

  clear(
    projectRootInput: string,
    reference: string | "all",
    at: string,
  ): number {
    const projectRoot = canonicalProjectRoot(projectRootInput);
    assertMutationTime(at);
    if (reference === "all") {
      assertNotBeforeLatest(
        this.database,
        projectRoot,
        at,
        "cleared_at IS NULL",
      );
      return Number(this.database.prepare(`
        UPDATE schedule_attention
        SET seen_at = COALESCE(seen_at, ?), cleared_at = ?
        WHERE project_root = ? AND cleared_at IS NULL
      `).run(at, at, projectRoot).changes);
    }
    const attention = this.resolve(projectRoot, reference);
    if (attention.clearedAt) return 0;
    assertAtOrAfter(at, attention.seenAt ?? attention.sourceAt);
    return Number(this.database.prepare(`
      UPDATE schedule_attention
      SET seen_at = COALESCE(seen_at, ?), cleared_at = ?
      WHERE attention_id = ? AND cleared_at IS NULL
    `).run(at, at, attention.attentionId).changes);
  }

  counts(projectRootInput: string): WorkflowScheduleInboxCounts {
    const projectRoot = canonicalProjectRoot(projectRootInput);
    const row = this.database.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN cleared_at IS NULL AND seen_at IS NULL THEN 1 ELSE 0 END), 0) AS unread,
        COALESCE(SUM(CASE WHEN cleared_at IS NULL AND seen_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS seen,
        COALESCE(SUM(CASE WHEN cleared_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS cleared
      FROM schedule_attention WHERE project_root = ?
    `).get(projectRoot) as SqlRow | undefined;
    return Object.freeze({
      unread: row ? requiredNumber(row, "unread") : 0,
      seen: row ? requiredNumber(row, "seen") : 0,
      cleared: row ? requiredNumber(row, "cleared") : 0,
    });
  }

  validateIntegrity(): void {
    const quick = this.database.prepare(
      "PRAGMA quick_check",
    ).get() as SqlRow | undefined;
    if (!quick || Object.values(quick)[0] !== "ok") {
      throw new Error("Workflow schedule inbox SQLite quick_check failed");
    }
    assertMetadata(this.database);
    const rows = this.database.prepare(
      "SELECT * FROM schedule_attention ORDER BY attention_id",
    ).all() as SqlRow[];
    for (const row of rows) attentionFromRow(row);
  }
}

function attentionFromRow(row: SqlRow): WorkflowScheduleAttention {
  let details: unknown;
  try {
    details = JSON.parse(requiredString(row, "details_json"));
  } catch {
    throw new Error("Workflow schedule inbox details are corrupt");
  }
  return normalizeWorkflowScheduleAttention({
    formatVersion: requiredNumber(row, "format_version"),
    attentionId: requiredString(row, "attention_id"),
    projectRoot: requiredString(row, "project_root"),
    kind: requiredString(row, "kind"),
    scheduleId: requiredString(row, "schedule_id"),
    definitionHash: requiredString(row, "definition_hash"),
    ...optional("occurrenceId", optionalString(row, "occurrence_id")),
    ...optional("runId", optionalString(row, "run_id")),
    ...optional("interactionId", optionalString(row, "interaction_id")),
    ...optional("workflowId", optionalString(row, "workflow_id")),
    ...optional("workflowName", optionalString(row, "workflow_name")),
    summary: requiredString(row, "summary"),
    details,
    sourceAt: requiredString(row, "source_at"),
    ...optional("seenAt", optionalString(row, "seen_at")),
    ...optional("clearedAt", optionalString(row, "cleared_at")),
  });
}

function immutable(
  attention: WorkflowScheduleAttention,
): Omit<WorkflowScheduleAttention, "seenAt" | "clearedAt"> {
  const { seenAt: _seenAt, clearedAt: _clearedAt, ...result } = attention;
  return result;
}

async function ensureInboxRoot(root: string): Promise<void> {
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const [stat, real] = await Promise.all([
    fs.promises.lstat(root),
    fs.promises.realpath(root),
  ]);
  if (!stat.isDirectory() || stat.isSymbolicLink() || real !== root) {
    throw new Error("Unsafe workflow schedule inbox root");
  }
  await fs.promises.chmod(root, 0o700);
}

async function assertDatabasePath(databasePath: string): Promise<void> {
  const stat = await fs.promises.lstat(databasePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024 * 1024) {
    throw new Error("Unsafe workflow schedule inbox database");
  }
  await fs.promises.chmod(databasePath, 0o600);
}

async function initializeDatabase(
  root: string,
  databasePath: string,
): Promise<void> {
  try {
    await fs.promises.lstat(databasePath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path.join(
    root,
    `.inbox-initialize-${crypto.randomUUID()}.sqlite`,
  );
  let database: DatabaseSync | undefined;
  try {
    const handle = await fs.promises.open(
      temporary,
      fs.constants.O_CREAT
        | fs.constants.O_EXCL
        | fs.constants.O_RDWR
        | fs.constants.O_NOFOLLOW,
      0o600,
    );
    await handle.close();
    database = new DatabaseSync(temporary, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });
    database.exec("PRAGMA journal_mode = DELETE");
    database.exec("PRAGMA synchronous = FULL");
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(WORKFLOW_SCHEDULE_INBOX_DATABASE_SQL);
      database.prepare(
        "INSERT INTO inbox_metadata(singleton, format_version) VALUES (1, ?)",
      ).run(WORKFLOW_SCHEDULE_INBOX_DATABASE_FORMAT_VERSION);
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the initialization failure.
      }
      throw error;
    }
    database.close();
    database = undefined;
    const source = await fs.promises.open(
      temporary,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      await source.sync();
    } finally {
      await source.close();
    }
    try {
      await fs.promises.link(temporary, databasePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await syncDirectory(root);
  } finally {
    database?.close();
    await fs.promises.rm(temporary, { force: true })
      .catch(() => undefined);
  }
}

function configure(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA trusted_schema = OFF");
  database.exec("PRAGMA synchronous = FULL");
  database.exec(
    `PRAGMA busy_timeout = ${WORKFLOW_SCHEDULE_INBOX_DATABASE_BUSY_TIMEOUT_MS}`,
  );
  database.exec("PRAGMA journal_mode = WAL");
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(
    directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function assertMetadata(database: DatabaseSync): void {
  const row = database.prepare(
    "SELECT format_version FROM inbox_metadata WHERE singleton = 1",
  ).get() as SqlRow | undefined;
  if (!row
    || requiredNumber(row, "format_version")
      !== WORKFLOW_SCHEDULE_INBOX_DATABASE_FORMAT_VERSION
    || pragmaNumber(database, "user_version")
      !== WORKFLOW_SCHEDULE_INBOX_DATABASE_FORMAT_VERSION) {
    throw new Error("Unsupported workflow schedule inbox database");
  }
}

function pragmaNumber(database: DatabaseSync, name: string): number {
  const row = database.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
  if (!row) throw new Error(`Missing SQLite pragma ${name}`);
  const value = Object.values(row)[0];
  if (typeof value !== "number") {
    throw new Error(`Invalid SQLite pragma ${name}`);
  }
  return value;
}

function canonicalProjectRoot(value: string): string {
  if (!path.isAbsolute(value) || path.resolve(value) !== value
    || Buffer.byteLength(value) > 16 * 1024
    || /[\u0000\r\n]/u.test(value)) {
    throw new TypeError("Invalid workflow schedule inbox project root");
  }
  return value;
}

function pageLimit(value = 100): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 200) {
    throw new TypeError("Workflow schedule inbox limit must be 1–200");
  }
  return value;
}

function assertMutationTime(value: string): void {
  if (!Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    throw new TypeError("Invalid workflow schedule inbox mutation time");
  }
}

function assertAtOrAfter(value: string, prior: string): void {
  if (Date.parse(value) < Date.parse(prior)) {
    throw new Error(
      "Workflow schedule inbox mutation precedes its attention",
    );
  }
}

function assertNotBeforeLatest(
  database: DatabaseSync,
  projectRoot: string,
  at: string,
  condition: string,
): void {
  const row = database.prepare(`
    SELECT source_at FROM schedule_attention
    WHERE project_root = ? AND ${condition}
    ORDER BY source_at DESC LIMIT 1
  `).get(projectRoot) as SqlRow | undefined;
  if (row) assertAtOrAfter(at, requiredString(row, "source_at"));
}

function optional(
  key: string,
  value: string | undefined,
): Record<string, string> {
  return value === undefined ? {} : { [key]: value };
}
