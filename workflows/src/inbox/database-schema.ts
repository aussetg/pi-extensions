export const WORKFLOW_SCHEDULE_INBOX_DATABASE_FORMAT_VERSION = 1;
export const WORKFLOW_SCHEDULE_INBOX_DATABASE_BUSY_TIMEOUT_MS = 5_000;

export const WORKFLOW_SCHEDULE_INBOX_DATABASE_SQL = String.raw`
CREATE TABLE inbox_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format_version INTEGER NOT NULL CHECK (format_version = 1)
) STRICT;

CREATE TABLE schedule_attention (
  attention_id TEXT PRIMARY KEY,
  format_version INTEGER NOT NULL CHECK (format_version = 1),
  project_root TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'run-waiting-ask',
    'run-waiting-apply',
    'run-completed',
    'run-failed',
    'run-stopped',
    'occurrence-skipped',
    'occurrence-failed',
    'schedule-blocked',
    'schedule-expired'
  )),
  schedule_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  occurrence_id TEXT,
  run_id TEXT,
  interaction_id TEXT,
  workflow_id TEXT,
  workflow_name TEXT,
  summary TEXT NOT NULL,
  details_json TEXT NOT NULL CHECK (json_valid(details_json)),
  source_at TEXT NOT NULL,
  seen_at TEXT,
  cleared_at TEXT,
  CHECK (cleared_at IS NULL OR seen_at IS NOT NULL)
) STRICT;

CREATE INDEX schedule_attention_project_unread
  ON schedule_attention(project_root, cleared_at, seen_at, source_at, attention_id);
CREATE INDEX schedule_attention_schedule
  ON schedule_attention(schedule_id, source_at, attention_id);
CREATE INDEX schedule_attention_run
  ON schedule_attention(run_id, source_at, attention_id);

PRAGMA user_version = 1;
`;
