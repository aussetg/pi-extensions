export const WORKFLOW_SCHEDULE_DATABASE_BUSY_TIMEOUT_MS = 5_000;
export const WORKFLOW_SCHEDULE_DATABASE_FORMAT_VERSION = 1;

export const WORKFLOW_SCHEDULE_DATABASE_SQL = String.raw`
CREATE TABLE schedule_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format_version INTEGER NOT NULL CHECK (format_version = 1),
  runtime_api_hash TEXT NOT NULL,
  schedule_id TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE schedule_definitions (
  schedule_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  template_hash TEXT NOT NULL,
  definition_created_at TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  PRIMARY KEY (schedule_id, definition_hash)
) STRICT;

CREATE TABLE schedule_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  schedule_id TEXT NOT NULL UNIQUE,
  definition_hash TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  status TEXT NOT NULL CHECK (status IN ('enabled', 'paused', 'blocked', 'expired')),
  launched_runs INTEGER NOT NULL CHECK (launched_runs >= 0),
  consecutive_failures INTEGER NOT NULL CHECK (consecutive_failures BETWEEN 0 AND 3),
  reason_json TEXT CHECK (reason_json IS NULL OR json_valid(reason_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (schedule_id, definition_hash)
    REFERENCES schedule_definitions(schedule_id, definition_hash)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (
    (status IN ('blocked', 'expired') AND reason_json IS NOT NULL)
    OR
    (status IN ('enabled', 'paused') AND reason_json IS NULL)
  )
) STRICT;

CREATE TABLE schedule_occurrences (
  occurrence_id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('timer', 'manual')),
  triggered_at TEXT NOT NULL,
  nominal_at TEXT,
  systemd_invocation_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('preparing', 'launched', 'skipped', 'failed')),
  run_id TEXT UNIQUE,
  reason_json TEXT CHECK (reason_json IS NULL OR json_valid(reason_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (schedule_id, definition_hash)
    REFERENCES schedule_definitions(schedule_id, definition_hash)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (
    trigger_kind = 'timer'
    OR (nominal_at IS NULL AND systemd_invocation_id IS NULL)
  ),
  CHECK (status <> 'launched' OR run_id IS NOT NULL),
  CHECK (status <> 'skipped' OR run_id IS NULL),
  CHECK (
    (status IN ('skipped', 'failed') AND reason_json IS NOT NULL)
    OR
    (status IN ('preparing', 'launched') AND reason_json IS NULL)
  )
) STRICT;
CREATE INDEX schedule_occurrences_time
  ON schedule_occurrences(created_at, occurrence_id);
CREATE INDEX schedule_occurrences_definition
  ON schedule_occurrences(definition_hash, created_at, occurrence_id);
CREATE UNIQUE INDEX schedule_one_preparing_occurrence
  ON schedule_occurrences(schedule_id)
  WHERE status = 'preparing';

PRAGMA user_version = 1;
`;
