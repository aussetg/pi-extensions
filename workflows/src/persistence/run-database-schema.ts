export const WORKFLOW_RUN_DATABASE_BUSY_TIMEOUT_MS = 5_000;
export const WORKFLOW_RUN_DATABASE_FORMAT_VERSION = 19 as const;

export const WORKFLOW_RUN_DATABASE_SQL = String.raw`
CREATE TABLE run_database_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format TEXT NOT NULL CHECK (format = 'pi-workflow-run-database'),
  format_version INTEGER NOT NULL CHECK (format_version = ${WORKFLOW_RUN_DATABASE_FORMAT_VERSION}),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE runs (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  workflow_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  workflow_source_hash TEXT NOT NULL,
  workflow_definition_hash TEXT NOT NULL,
  invocation_snapshot_hash TEXT NOT NULL,
  runtime_api_hash TEXT NOT NULL,
  invocation_hash TEXT NOT NULL,
  resources_hash TEXT NOT NULL,
  project_binding_hash TEXT NOT NULL,
  route_snapshot_hash TEXT NOT NULL,
  static_resources_hash TEXT NOT NULL,
  context_identity_hash TEXT NOT NULL,
  storage_policy_hash TEXT NOT NULL,
  launch_authority TEXT NOT NULL CHECK (launch_authority IN ('model', 'user', 'rpc', 'schedule')),
  launch_origin_kind TEXT NOT NULL CHECK (launch_origin_kind IN ('interactive', 'schedule')),
  launch_mode TEXT CHECK (launch_mode IS NULL OR launch_mode IN ('await', 'async')),
  launch_session_id TEXT,
  launch_project_root TEXT,
  launch_branch_anchor TEXT,
  launch_schedule_id TEXT,
  launch_schedule_definition_hash TEXT,
  launch_occurrence_id TEXT,
  launch_triggered_at TEXT,
  launch_nominal_trigger_at TEXT,
  exposure TEXT NOT NULL CHECK (exposure IN ('human', 'model')),
  policy_hash TEXT NOT NULL,
  project_trusted INTEGER NOT NULL CHECK (project_trusted IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'paused', 'completed', 'failed', 'stopped')),
  reason_json TEXT CHECK (reason_json IS NULL OR json_valid(reason_json)),
  safety_concurrency INTEGER NOT NULL CHECK (safety_concurrency >= 1),
  safety_maximum_agent_launches INTEGER NOT NULL CHECK (safety_maximum_agent_launches >= 1),
  safety_memory_bytes INTEGER NOT NULL CHECK (safety_memory_bytes >= 1),
  safety_tasks INTEGER NOT NULL CHECK (safety_tasks >= 1),
  safety_cpu_quota_percent INTEGER NOT NULL CHECK (safety_cpu_quota_percent >= 1),
  safety_cpu_weight INTEGER NOT NULL CHECK (safety_cpu_weight >= 1),
  safety_output_bytes INTEGER NOT NULL CHECK (safety_output_bytes >= 1),
  safety_command_timeout_ms INTEGER NOT NULL CHECK (safety_command_timeout_ms >= 1),
  safety_run_wall_clock_ms INTEGER NOT NULL CHECK (safety_run_wall_clock_ms >= 1),
  safety_agent_wall_clock_ms INTEGER NOT NULL CHECK (safety_agent_wall_clock_ms >= 1),
  safety_inference_requests_per_agent INTEGER NOT NULL CHECK (safety_inference_requests_per_agent >= 1),
  safety_inference_cost_stop_cents INTEGER NOT NULL CHECK (safety_inference_cost_stop_cents >= 1),
  safety_inference_timeout_ms INTEGER NOT NULL CHECK (safety_inference_timeout_ms >= 1),
  root_scope_id TEXT NOT NULL REFERENCES scopes(scope_id) DEFERRABLE INITIALLY DEFERRED,
  current_operation_id TEXT REFERENCES operations(operation_id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
  root_terminal_key TEXT,
  result_present INTEGER NOT NULL CHECK (result_present IN (0, 1)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK (launch_authority <> 'model' OR exposure = 'model'),
  CHECK (
    (
      launch_origin_kind = 'interactive'
      AND launch_authority IN ('model', 'user', 'rpc')
      AND launch_mode IS NOT NULL
      AND launch_session_id IS NOT NULL
      AND launch_project_root IS NOT NULL
      AND launch_schedule_id IS NULL
      AND launch_schedule_definition_hash IS NULL
      AND launch_occurrence_id IS NULL
      AND launch_triggered_at IS NULL
      AND launch_nominal_trigger_at IS NULL
    )
    OR
    (
      launch_origin_kind = 'schedule'
      AND launch_authority = 'schedule'
      AND launch_mode IS NULL
      AND launch_session_id IS NULL
      AND launch_project_root IS NULL
      AND launch_branch_anchor IS NULL
      AND launch_schedule_id IS NOT NULL
      AND launch_schedule_definition_hash IS NOT NULL
      AND launch_occurrence_id IS NOT NULL
      AND launch_triggered_at IS NOT NULL
    )
  ),
  CHECK (workflow_id NOT LIKE 'project:%' OR project_trusted = 1),
  CHECK ((status = 'completed') = (root_terminal_key IS NOT NULL)),
  CHECK ((status = 'completed') = (result_present = 1)),
  CHECK (result_present = 1 OR result_json IS NULL),
  CHECK ((status IN ('completed', 'failed', 'stopped')) = (ended_at IS NOT NULL))
) STRICT;

CREATE TABLE run_completion_intents (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id) ON DELETE RESTRICT,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  record_hash TEXT NOT NULL
) STRICT;

CREATE TABLE run_storage_quotas (
  filesystem_uuid TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED,
  metadata_uuid TEXT NOT NULL,
  qgroup_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  maximum_exclusive_bytes TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'pending', 'active', 'exceeded', 'cleanup-pending', 'removed'
  )),
  status_flags TEXT,
  referenced_bytes TEXT,
  exclusive_bytes TEXT,
  receipt_hash TEXT,
  observed_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, qgroup_id)
) STRICT;

CREATE TABLE run_storage_quota_members (
  filesystem_uuid TEXT NOT NULL REFERENCES run_storage_quotas(filesystem_uuid)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  subvolume_id TEXT NOT NULL,
  subvolume_uuid TEXT NOT NULL,
  object_path TEXT NOT NULL,
  authority_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'assigned', 'retired')),
  assigned_at TEXT,
  retired_at TEXT,
  PRIMARY KEY (filesystem_uuid, subvolume_id),
  UNIQUE (filesystem_uuid, subvolume_uuid),
  UNIQUE (filesystem_uuid, object_path)
) STRICT;

CREATE TABLE run_storage_observations (
  observation_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED,
  filesystem_uuid TEXT NOT NULL REFERENCES run_storage_quotas(filesystem_uuid)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN (
    'admission', 'mutation', 'checkpoint', 'exceeded', 'cleanup'
  )),
  capacity_bytes TEXT NOT NULL,
  available_bytes TEXT NOT NULL,
  required_reserve_bytes TEXT NOT NULL,
  referenced_bytes TEXT,
  exclusive_bytes TEXT,
  observation_hash TEXT NOT NULL UNIQUE,
  observed_at TEXT NOT NULL
) STRICT;
CREATE INDEX run_storage_observations_time
  ON run_storage_observations(filesystem_uuid, observed_at, observation_id);

CREATE TABLE run_capabilities (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  capability TEXT NOT NULL CHECK (capability IN ('read-project', 'proposal-write', 'host-command', 'mediated-network', 'human-input')),
  PRIMARY KEY (run_id, ordinal),
  UNIQUE (run_id, capability)
) STRICT;

CREATE TABLE worklist_groups (
  worklist_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  source_site TEXT NOT NULL,
  occurrence INTEGER NOT NULL CHECK (occurrence >= 0),
  manifest_hash TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'failed')),
  item_count INTEGER NOT NULL CHECK (item_count >= 0),
  settled_count INTEGER NOT NULL CHECK (settled_count >= 0 AND settled_count <= item_count),
  active_ordinal INTEGER CHECK (active_ordinal IS NULL OR (active_ordinal >= 0 AND active_ordinal < item_count)),
  next_ordinal INTEGER CHECK (next_ordinal IS NULL OR (next_ordinal >= 0 AND next_ordinal < item_count)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (run_id, source_site, occurrence),
  UNIQUE (run_id, worklist_id),
  CHECK ((status = 'active') = (ended_at IS NULL)),
  CHECK (status = 'active' OR active_ordinal IS NULL),
  CHECK (status = 'active' OR next_ordinal IS NULL)
) STRICT;
CREATE INDEX worklist_groups_run_status
  ON worklist_groups(run_id, status, created_at, worklist_id);
CREATE UNIQUE INDEX worklist_groups_one_active
  ON worklist_groups(run_id) WHERE status = 'active';

CREATE TABLE worklist_items (
  worklist_id TEXT NOT NULL REFERENCES worklist_groups(worklist_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  item_key TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'completed', 'failed', 'skipped')),
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (worklist_id, ordinal),
  UNIQUE (worklist_id, item_key),
  CHECK ((status IN ('pending', 'active')) = (ended_at IS NULL))
) STRICT;
CREATE INDEX worklist_items_worklist_status
  ON worklist_items(worklist_id, status, ordinal);

CREATE TABLE invocation_resources (
  resource_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('measurement-profile', 'agent-capsule')),
  input_path TEXT NOT NULL,
  selector TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  resource_json TEXT NOT NULL CHECK (json_valid(resource_json)),
  UNIQUE (run_id, kind, input_path),
  UNIQUE (run_id, resource_id)
) STRICT;
CREATE INDEX invocation_resources_run_kind ON invocation_resources(run_id, kind, input_path);

CREATE TABLE events (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  type TEXT NOT NULL,
  operation_id TEXT REFERENCES operations(operation_id) DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT REFERENCES scopes(scope_id) DEFERRABLE INITIALLY DEFERRED,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, sequence),
  UNIQUE (run_id, revision)
) STRICT;
CREATE INDEX events_operation_sequence ON events(operation_id, sequence);
CREATE INDEX events_scope_sequence ON events(scope_id, sequence);

CREATE TABLE human_interactions (
  interaction_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind = 'ask'),
  status TEXT NOT NULL CHECK (status IN ('waiting', 'answered', 'cancelled')),
  challenge_hash TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  CHECK ((status = 'waiting') = (resolved_at IS NULL)),
  CHECK ((status = 'answered') = (response_json IS NOT NULL))
) STRICT;
CREATE INDEX human_interactions_run_status ON human_interactions(run_id, status, requested_at);

CREATE TABLE control_requests (
  request_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN (
    'pause', 'resume', 'stop', 'stop-effect', 'ask-response'
  )),
  target_id TEXT,
  challenge_hash TEXT,
  value_json TEXT CHECK (value_json IS NULL OR json_valid(value_json)),
  actor TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'rejected')),
  reason_json TEXT CHECK (reason_json IS NULL OR json_valid(reason_json)),
  requested_at TEXT NOT NULL,
  processed_at TEXT,
  CHECK ((status = 'pending') = (processed_at IS NULL))
) STRICT;
CREATE INDEX control_requests_run_status ON control_requests(run_id, status, requested_at, request_id);

CREATE TABLE scopes (
  scope_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  parent_scope_id TEXT REFERENCES scopes(scope_id) DEFERRABLE INITIALLY DEFERRED,
  owner_operation_id TEXT REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('root', 'parallel-branch', 'map-item')),
  sibling_ordinal INTEGER NOT NULL CHECK (sibling_ordinal >= 0),
  lane_key TEXT,
  seed_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'failed', 'cancelled')),
  terminal_key TEXT,
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  created_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (run_id, path),
  UNIQUE (run_id, scope_id),
  UNIQUE (owner_operation_id, sibling_ordinal),
  CHECK ((kind = 'root') = (parent_scope_id IS NULL)),
  CHECK ((kind = 'root') = (owner_operation_id IS NULL)),
  CHECK ((kind IN ('parallel-branch', 'map-item')) = (lane_key IS NOT NULL)),
  CHECK ((status = 'active') = (terminal_key IS NULL)),
  CHECK ((status = 'active') = (ended_at IS NULL)),
  CHECK ((status IN ('failed', 'cancelled')) = (failure_json IS NOT NULL))
) STRICT;
CREATE INDEX scopes_parent_sibling ON scopes(parent_scope_id, sibling_ordinal);
CREATE INDEX scopes_owner_sibling ON scopes(owner_operation_id, sibling_ordinal);

CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  cursor INTEGER NOT NULL CHECK (cursor >= 0),
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'parallel', 'map', 'agent', 'command', 'ask', 'measure',
    'record-experiment'
  )),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  source_site TEXT NOT NULL,
  descriptor_source_site TEXT,
  title TEXT,
  semantic_input_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'completed', 'failed', 'stopped', 'cancelled')),
  result_present INTEGER NOT NULL CHECK (result_present IN (0, 1)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  previous_call_key TEXT,
  semantic_key TEXT,
  call_key TEXT,
  completion_authority TEXT CHECK (
    completion_authority IS NULL
    OR completion_authority IN ('finish-work', 'host-effect', 'structural-join')
  ),
  replay_policy TEXT CHECK (
    replay_policy IS NULL OR replay_policy IN ('immutable', 'never')
  ),
  result_hash TEXT,
  checkpoint_id TEXT
    REFERENCES physical_workspace_checkpoints(checkpoint_id)
    DEFERRABLE INITIALLY DEFERRED,
  replay_source_run_id TEXT,
  replay_source_operation_id TEXT,
  replay_source_scope_path TEXT,
  replay_source_cursor INTEGER CHECK (
    replay_source_cursor IS NULL OR replay_source_cursor >= 0
  ),
  replay_source_call_key TEXT,
  settlement_outcome TEXT CHECK (
    settlement_outcome IS NULL
    OR settlement_outcome IN ('success', 'failure')
  ),
  settlement_semantic_key TEXT,
  settlement_completion_authority TEXT CHECK (
    settlement_completion_authority IS NULL
    OR settlement_completion_authority IN ('finish-work', 'host-effect')
  ),
  settlement_replay_policy TEXT CHECK (
    settlement_replay_policy IS NULL
    OR settlement_replay_policy IN ('immutable', 'never')
  ),
  settled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (scope_id, cursor),
  UNIQUE (run_id, path),
  UNIQUE (run_id, ordinal),
  UNIQUE (run_id, operation_id),
  UNIQUE (run_id, call_key),
  CHECK (kind != 'agent' OR checkpoint_id IS NULL),
  CHECK ((status = 'completed') = (result_present = 1)),
  CHECK (
    (result_json IS NOT NULL) = (
      status = 'completed'
      OR settlement_outcome = 'success'
    )
  ),
  CHECK (
    (failure_json IS NOT NULL) = (
      status = 'failed'
      OR settlement_outcome = 'failure'
    )
  ),
  CHECK ((status IN ('completed', 'failed')) = (call_key IS NOT NULL)),
  CHECK ((status IN ('running', 'waiting')) = (ended_at IS NULL)),
  CHECK (
    (call_key IS NULL) = (previous_call_key IS NULL)
    AND (call_key IS NULL) = (semantic_key IS NULL)
    AND (call_key IS NULL) = (completion_authority IS NULL)
    AND (call_key IS NULL) = (replay_policy IS NULL)
    AND (call_key IS NULL) = (result_hash IS NULL)
  ),
  CHECK (
    (replay_source_run_id IS NULL) = (replay_source_operation_id IS NULL)
    AND (replay_source_run_id IS NULL) = (replay_source_scope_path IS NULL)
    AND (replay_source_run_id IS NULL) = (replay_source_cursor IS NULL)
    AND (replay_source_run_id IS NULL) = (replay_source_call_key IS NULL)
  ),
  CHECK (
    (settlement_outcome IS NULL) = (settled_at IS NULL)
    AND (settlement_outcome IS NULL) = (settlement_semantic_key IS NULL)
    AND (settlement_outcome IS NULL)
      = (settlement_completion_authority IS NULL)
    AND (settlement_outcome IS NULL)
      = (settlement_replay_policy IS NULL)
    AND (
      settlement_outcome IS NULL
      OR settlement_outcome = 'success'
        AND result_json IS NOT NULL
        AND failure_json IS NULL
      OR settlement_outcome = 'failure'
        AND result_json IS NULL
        AND failure_json IS NOT NULL
    )
  )
) STRICT;
CREATE INDEX operations_scope_cursor ON operations(scope_id, cursor);
CREATE INDEX operations_run_ordinal ON operations(run_id, ordinal);
CREATE INDEX operations_run_status ON operations(run_id, status, ordinal);
CREATE INDEX operations_run_kind_ordinal
  ON operations(run_id, kind, ordinal);
CREATE INDEX operations_replay_source
  ON operations(
    replay_source_run_id,
    replay_source_scope_path,
    replay_source_cursor
  );

CREATE TABLE effect_progress (
  operation_id TEXT PRIMARY KEY
    REFERENCES operations(operation_id) ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL
    REFERENCES runs(run_id) ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED,
  message TEXT,
  current INTEGER CHECK (current IS NULL OR current >= 0),
  total INTEGER CHECK (total IS NULL OR total >= 0),
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, operation_id),
  CHECK (current IS NULL OR total IS NULL OR current <= total)
) STRICT;
CREATE INDEX effect_progress_run_updated
  ON effect_progress(run_id, updated_at DESC, operation_id);

CREATE TABLE agent_completions (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) DEFERRABLE INITIALLY DEFERRED,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id) DEFERRABLE INITIALLY DEFERRED,
  execution_id TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  record_hash TEXT NOT NULL
) STRICT;

CREATE TABLE agent_handoffs (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  execution_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  instruction_hash TEXT NOT NULL,
  output_schema_hash TEXT NOT NULL,
  finish_schema_hash TEXT NOT NULL,
  evidence_boundary_hash TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  output_json TEXT NOT NULL CHECK (json_valid(output_json)),
  output_hash TEXT NOT NULL,
  handoff TEXT NOT NULL,
  handoff_hash TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  UNIQUE (run_id, operation_id)
) STRICT;
CREATE INDEX agent_handoffs_run_time
  ON agent_handoffs(run_id, committed_at, operation_id);

CREATE TABLE scope_workspaces (
  scope_id TEXT PRIMARY KEY REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  generation_id TEXT NOT NULL UNIQUE
    REFERENCES workspace_generations(generation_id)
    DEFERRABLE INITIALLY DEFERRED,
  object_id TEXT NOT NULL,
  fork_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  current_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  state TEXT NOT NULL CHECK (state IN ('mutable', 'dormant', 'retired')),
  authority_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  UNIQUE (run_id, scope_id)
) STRICT;

CREATE TABLE workspace_generations (
  generation_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT NOT NULL REFERENCES scope_workspaces(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  object_id TEXT NOT NULL,
  storage_name TEXT NOT NULL,
  source_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  state TEXT NOT NULL CHECK (state IN ('active', 'staged', 'displaced', 'retired')),
  authority_hash TEXT NOT NULL,
  lineage_hash TEXT NOT NULL,
  generation_anchor_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  UNIQUE (run_id, generation_id)
) STRICT;
CREATE UNIQUE INDEX workspace_generations_one_active
  ON workspace_generations(scope_id) WHERE state = 'active';

CREATE TABLE workspace_generation_roots (
  generation_id TEXT NOT NULL REFERENCES workspace_generations(generation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  semantic_path TEXT NOT NULL,
  object_parent TEXT NOT NULL,
  project_relative TEXT NOT NULL,
  inspection_json TEXT NOT NULL CHECK (json_valid(inspection_json)),
  authority_hash TEXT NOT NULL,
  root_hash TEXT NOT NULL,
  PRIMARY KEY (generation_id, ordinal),
  UNIQUE (generation_id, semantic_path)
) STRICT;

CREATE TABLE workspace_replacements (
  replacement_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT NOT NULL REFERENCES scope_workspaces(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  source_checkpoint_id TEXT NOT NULL REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  target_checkpoint_id TEXT NOT NULL REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  old_generation_id TEXT NOT NULL,
  old_object_id TEXT NOT NULL,
  old_authority_hash TEXT NOT NULL,
  new_generation_id TEXT NOT NULL UNIQUE,
  new_object_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'prepared', 'active', 'retired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  UNIQUE (run_id, operation_id)
) STRICT;
CREATE INDEX workspace_replacements_scope_state
  ON workspace_replacements(scope_id, state, created_at);

CREATE TABLE physical_workspace_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  owner_operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  checkpoint_operation_id TEXT NOT NULL,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  generation_id TEXT NOT NULL
    REFERENCES workspace_generations(generation_id)
    DEFERRABLE INITIALLY DEFERRED,
  object_id TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  inventory_hash TEXT NOT NULL,
  changed_paths_json TEXT NOT NULL CHECK (json_valid(changed_paths_json)),
  created_at TEXT NOT NULL,
  checkpoint_hash TEXT NOT NULL,
  UNIQUE (run_id, checkpoint_operation_id),
  UNIQUE (run_id, checkpoint_id)
) STRICT;
CREATE INDEX physical_workspace_checkpoints_scope_time
  ON physical_workspace_checkpoints(scope_id, created_at, checkpoint_id);

CREATE TABLE workspace_checkpoint_roots (
  checkpoint_id TEXT NOT NULL REFERENCES physical_workspace_checkpoints(checkpoint_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  semantic_path TEXT NOT NULL,
  object_parent TEXT NOT NULL,
  project_relative TEXT NOT NULL,
  object_path TEXT NOT NULL,
  inspection_json TEXT NOT NULL CHECK (json_valid(inspection_json)),
  authority_hash TEXT NOT NULL,
  receipt_hash TEXT NOT NULL,
  root_hash TEXT NOT NULL,
  PRIMARY KEY (checkpoint_id, ordinal),
  UNIQUE (checkpoint_id, semantic_path)
) STRICT;

CREATE TABLE workspace_checkpoint_imports (
  checkpoint_id TEXT PRIMARY KEY
    REFERENCES physical_workspace_checkpoints(checkpoint_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL
    REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  source_run_id TEXT NOT NULL,
  source_checkpoint_id TEXT NOT NULL,
  source_checkpoint_hash TEXT NOT NULL,
  source_operation_id TEXT NOT NULL,
  source_scope_path TEXT NOT NULL,
  source_roots_json TEXT NOT NULL CHECK (json_valid(source_roots_json)),
  imported_at TEXT NOT NULL,
  import_hash TEXT NOT NULL UNIQUE,
  UNIQUE (run_id, source_run_id, source_checkpoint_id, checkpoint_id),
  CHECK (run_id <> source_run_id)
) STRICT;
CREATE INDEX workspace_checkpoint_imports_source
  ON workspace_checkpoint_imports(
    source_run_id,
    source_checkpoint_id,
    checkpoint_id
  );

CREATE TABLE workspace_edges (
  edge_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN (
    'sequential',
    'fork',
    'join-evidence',
    'join',
    'replay',
    'restore'
  )),
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  parent_scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  child_scope_id TEXT REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  source_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  target_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  lane_terminal_key TEXT,
  lane_outcome TEXT CHECK (
    lane_outcome IS NULL
    OR lane_outcome IN ('success', 'failure', 'cancelled')
  ),
  created_at TEXT NOT NULL,
  edge_hash TEXT NOT NULL,
  UNIQUE (
    run_id, kind, operation_id, parent_scope_id, child_scope_id,
    source_checkpoint_id, target_checkpoint_id
  ),
  CHECK (
    (
      kind = 'join-evidence'
      AND lane_terminal_key IS NOT NULL
      AND lane_outcome IS NOT NULL
    )
    OR (
      kind <> 'join-evidence'
      AND lane_terminal_key IS NULL
      AND lane_outcome IS NULL
    )
  )
) STRICT;
CREATE INDEX workspace_edges_operation_kind
  ON workspace_edges(operation_id, kind, edge_id);

CREATE TABLE artifacts (
  digest TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('text/plain; charset=utf-8', 'application/json', 'application/octet-stream')),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  body_path TEXT NOT NULL,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX artifacts_run_created ON artifacts(run_id, created_at, digest);

CREATE TABLE operation_artifacts (
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  artifact_digest TEXT NOT NULL REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  role TEXT NOT NULL CHECK (role IN ('input', 'output', 'evidence', 'progress')),
  name TEXT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (operation_id, role, ordinal),
  UNIQUE (operation_id, role, name)
) STRICT;
CREATE INDEX operation_artifacts_digest ON operation_artifacts(artifact_digest, operation_id);

CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  number INTEGER NOT NULL CHECK (number >= 1),
  effect TEXT NOT NULL CHECK (effect IN ('agent', 'command')),
  execution_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'completed', 'failed', 'stopped', 'cancelled')),
  usage_json TEXT NOT NULL CHECK (json_valid(usage_json)),
  resources_json TEXT CHECK (resources_json IS NULL OR json_valid(resources_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (operation_id, number),
  CHECK ((status IN ('running', 'waiting')) = (ended_at IS NULL))
) STRICT;
CREATE INDEX attempts_run_status ON attempts(run_id, status, updated_at);

CREATE TABLE agent_telemetry (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  execution_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN (
    'starting', 'idle', 'model', 'tool', 'retrying', 'yielded',
    'stopping', 'finished', 'failed', 'stopped'
  )),
  agent_session_id TEXT,
  model TEXT,
  last_event_type TEXT NOT NULL,
  progress_json TEXT NOT NULL CHECK (json_valid(progress_json)),
  activity_count INTEGER NOT NULL CHECK (activity_count >= 0),
  omitted_activity_count INTEGER NOT NULL CHECK (omitted_activity_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, attempt_id),
  UNIQUE (run_id, execution_id)
) STRICT;
CREATE INDEX agent_telemetry_run_updated ON agent_telemetry(run_id, updated_at, attempt_id);

CREATE TABLE agent_activities (
  attempt_id TEXT NOT NULL REFERENCES agent_telemetry(attempt_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  source_sequence INTEGER NOT NULL CHECK (source_sequence >= 1),
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_bytes INTEGER NOT NULL CHECK (payload_bytes >= 2),
  at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, ordinal)
) STRICT;
CREATE INDEX agent_activities_attempt_time ON agent_activities(attempt_id, at, ordinal);

CREATE TABLE coordinator_telemetry (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  state TEXT NOT NULL CHECK (state IN ('active', 'settled', 'exited')),
  unit TEXT NOT NULL,
  pid INTEGER NOT NULL CHECK (pid >= 1),
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK ((state = 'active') = (ended_at IS NULL))
) STRICT;

CREATE TABLE subvolume_actions (
  action_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  object_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('snapshot', 'delete')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'quarantined')),
  source_object_id TEXT REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  source_filesystem_uuid TEXT NOT NULL,
  source_metadata_uuid TEXT NOT NULL,
  source_subvolume_uuid TEXT NOT NULL,
  source_parent_uuid TEXT NOT NULL,
  source_received_uuid TEXT NOT NULL,
  source_read_only INTEGER NOT NULL CHECK (source_read_only IN (0, 1)),
  source_authority_hash TEXT NOT NULL,
  target_role TEXT NOT NULL CHECK (target_role IN (
    'launch', 'workspace', 'checkpoint'
  )),
  target_lifecycle TEXT NOT NULL CHECK (target_lifecycle IN ('active', 'retained')),
  target_name TEXT NOT NULL,
  requested_read_only INTEGER NOT NULL CHECK (requested_read_only IN (0, 1)),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN (
    'launch', 'workspace', 'operation', 'checkpoint', 'run-deletion'
  )),
  owner_id TEXT NOT NULL,
  syscall_errno INTEGER CHECK (syscall_errno IS NULL OR (syscall_errno >= 0 AND syscall_errno <= 4096)),
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  intent_at TEXT NOT NULL,
  committed_at TEXT,
  quarantined_at TEXT,
  UNIQUE (run_id, action_id),
  CHECK (target_name = object_id),
  CHECK (
    (state = 'pending' AND syscall_errno IS NULL AND failure_json IS NULL
      AND committed_at IS NULL AND quarantined_at IS NULL)
    OR
    (state = 'committed' AND syscall_errno IS NOT NULL AND failure_json IS NULL
      AND committed_at IS NOT NULL AND quarantined_at IS NULL)
    OR
    (state = 'quarantined' AND failure_json IS NOT NULL
      AND committed_at IS NULL AND quarantined_at IS NOT NULL)
  )
) STRICT;
CREATE UNIQUE INDEX subvolume_actions_snapshot_object
  ON subvolume_actions(run_id, object_id) WHERE kind = 'snapshot';
CREATE UNIQUE INDEX subvolume_actions_one_launch
  ON subvolume_actions(run_id) WHERE kind = 'snapshot' AND target_role = 'launch';
CREATE UNIQUE INDEX subvolume_actions_one_root_workspace
  ON subvolume_actions(run_id) WHERE kind = 'snapshot' AND owner_kind = 'workspace';
CREATE UNIQUE INDEX subvolume_actions_pending_delete
  ON subvolume_actions(run_id, object_id) WHERE kind = 'delete' AND state = 'pending';
CREATE INDEX subvolume_actions_run_state
  ON subvolume_actions(run_id, state, intent_at, action_id);

CREATE TABLE subvolume_objects (
  object_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  role TEXT NOT NULL CHECK (role IN (
    'launch', 'workspace', 'checkpoint'
  )),
  lifecycle TEXT NOT NULL CHECK (lifecycle IN (
    'active', 'retained', 'delete-pending', 'deleted', 'quarantined'
  )),
  creation_action_id TEXT NOT NULL UNIQUE
    REFERENCES subvolume_actions(action_id) DEFERRABLE INITIALLY DEFERRED,
  source_object_id TEXT REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  filesystem_uuid TEXT NOT NULL,
  metadata_uuid TEXT NOT NULL,
  subvolume_uuid TEXT NOT NULL,
  parent_uuid TEXT NOT NULL,
  received_uuid TEXT NOT NULL,
  read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
  authority_hash TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  storage_name TEXT NOT NULL,
  subvolume_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  change_transaction TEXT NOT NULL,
  creation_transaction TEXT NOT NULL,
  root_item_flags TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delete_action_id TEXT UNIQUE
    REFERENCES subvolume_actions(action_id) DEFERRABLE INITIALLY DEFERRED,
  deleted_at TEXT,
  UNIQUE (run_id, object_id),
  UNIQUE (run_id, storage_name),
  UNIQUE (run_id, authority_hash),
  CHECK (storage_name = object_id),
  CHECK (
    (lifecycle IN ('active', 'retained', 'quarantined')
      AND delete_action_id IS NULL AND deleted_at IS NULL)
    OR
    (lifecycle = 'delete-pending' AND delete_action_id IS NOT NULL AND deleted_at IS NULL)
    OR
    (lifecycle = 'deleted' AND delete_action_id IS NOT NULL AND deleted_at IS NOT NULL)
  )
) STRICT;
CREATE INDEX subvolume_objects_run_lifecycle
  ON subvolume_objects(run_id, lifecycle, created_at, object_id);

CREATE TABLE project_bindings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  project_id TEXT NOT NULL,
  canonical_root TEXT NOT NULL,
  cwd_relative TEXT NOT NULL,
  live_filesystem_uuid TEXT NOT NULL,
  live_metadata_uuid TEXT NOT NULL,
  live_subvolume_uuid TEXT NOT NULL,
  live_parent_uuid TEXT NOT NULL,
  live_received_uuid TEXT NOT NULL,
  live_read_only INTEGER NOT NULL CHECK (live_read_only IN (0, 1)),
  live_authority_hash TEXT NOT NULL,
  git_pointer_base64 TEXT,
  git_pointer_hash TEXT,
  git_dir TEXT,
  storage_filesystem_uuid TEXT NOT NULL,
  storage_metadata_uuid TEXT NOT NULL,
  bootstrap_format TEXT NOT NULL,
  launch_action_id TEXT NOT NULL UNIQUE,
  launch_object_id TEXT NOT NULL UNIQUE,
  binding_hash TEXT NOT NULL,
  admitted_at TEXT NOT NULL,
  CHECK (
    (git_pointer_base64 IS NULL AND git_pointer_hash IS NULL AND git_dir IS NULL)
    OR
    (git_pointer_base64 IS NOT NULL AND git_pointer_hash IS NOT NULL AND git_dir IS NOT NULL)
  ),
  CHECK (storage_filesystem_uuid = live_filesystem_uuid),
  CHECK (storage_metadata_uuid = live_metadata_uuid)
) STRICT;

CREATE TABLE structural_joins (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  cursor INTEGER NOT NULL CHECK (cursor >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('parallel', 'map')),
  previous_call_key TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  output_order_json TEXT NOT NULL CHECK (json_valid(output_order_json)),
  join_key TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  UNIQUE (scope_id, cursor),
  UNIQUE (run_id, join_key)
) STRICT;

CREATE TABLE structural_join_lanes (
  operation_id TEXT NOT NULL REFERENCES structural_joins(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  lane_key TEXT NOT NULL,
  scope_id TEXT NOT NULL UNIQUE REFERENCES scopes(scope_id) DEFERRABLE INITIALLY DEFERRED,
  terminal_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'cancelled')),
  PRIMARY KEY (operation_id, ordinal),
  UNIQUE (operation_id, lane_key)
) STRICT;

`;
