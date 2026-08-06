export const WORKFLOW_RUN_DATABASE_BUSY_TIMEOUT_MS = 5_000;

/**
 * Semantic store for receiver-acknowledged proposal handoff.
 *
 * This is deliberately a separate SQLite format from the per-run execution
 * database below. It has no candidate, workspace-mutation, or migration
 * tables. The execution database owns ordinary workflow execution only; it is
 * not an authority or compatibility backend for proposal transitions.
 */
export const WORKFLOW_PROPOSAL_DATABASE_FORMAT =
  "pi-workflow-proposal-database" as const;
export const WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION = 4 as const;

export const WORKFLOW_PROPOSAL_DATABASE_SQL = String.raw`
CREATE TABLE proposal_database_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format TEXT NOT NULL CHECK (format = 'pi-workflow-proposal-database'),
    format_version INTEGER NOT NULL CHECK (format_version = 4),
  policy_hash TEXT NOT NULL,
  curation_policy_hash TEXT NOT NULL,
  settlement_policy_hash TEXT NOT NULL,
    live_apply_policy_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE managed_projects (
  project_id TEXT PRIMARY KEY,
  policy_hash TEXT NOT NULL,
  initial_object_id TEXT NOT NULL UNIQUE,
  project_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  registered_at TEXT NOT NULL
) STRICT;

CREATE TABLE accepted_lineages (
  project_id TEXT PRIMARY KEY
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  accepted_object_id TEXT NOT NULL,
  accepted_object_receipt_hash TEXT NOT NULL,
  accepted_authority_hash TEXT NOT NULL,
  lineage_hash TEXT NOT NULL UNIQUE,
  source_transition_id TEXT
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  policy_hash TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  record_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json))
) STRICT;

CREATE TABLE accepted_lineage_history (
  project_id TEXT NOT NULL
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  accepted_object_id TEXT NOT NULL,
  lineage_hash TEXT NOT NULL UNIQUE,
  source_transition_id TEXT
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  record_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (project_id, revision),
  UNIQUE (project_id, accepted_object_id)
) STRICT;

CREATE TABLE proposal_transitions (
  transition_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN (
    'preparing', 'proposal-ready', 'curating',
    'physical-ready', 'accepted', 'rejected'
  )),
  semantic_revision INTEGER NOT NULL CHECK (semantic_revision >= 0),
  policy_hash TEXT NOT NULL,
  reservation_hash TEXT NOT NULL UNIQUE,
  reservation_json TEXT NOT NULL CHECK (json_valid(reservation_json)),
  state_hash TEXT NOT NULL,
  inventory_artifact_digest TEXT
    REFERENCES proposal_artifacts(digest) ON DELETE RESTRICT,
  protected_artifact_digest TEXT
    REFERENCES proposal_artifacts(digest) ON DELETE RESTRICT,
  reserved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (inventory_artifact_digest IS NULL) =
    (protected_artifact_digest IS NULL)
  )
) STRICT;
CREATE UNIQUE INDEX proposal_transitions_one_open_per_project
  ON proposal_transitions(project_id)
  WHERE status NOT IN ('accepted', 'rejected');
CREATE INDEX proposal_transitions_project_status
  ON proposal_transitions(project_id, status, reserved_at, transition_id);

CREATE TABLE proposal_object_bindings (
  object_id TEXT PRIMARY KEY,
  transition_id TEXT NOT NULL
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('W', 'P', 'C', 'F')),
  selection_revision INTEGER
    CHECK (selection_revision IS NULL OR selection_revision >= 1),
  selection_id TEXT,
  source_object_id TEXT NOT NULL,
  expected_read_only INTEGER NOT NULL CHECK (expected_read_only IN (0, 1)),
  policy_hash TEXT NOT NULL,
  binding_hash TEXT NOT NULL UNIQUE,
  binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
  receipt_hash TEXT UNIQUE,
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  bound_at TEXT NOT NULL,
  receipted_at TEXT,
  CHECK (
    (role IN ('W', 'P')
      AND selection_revision IS NULL AND selection_id IS NULL)
    OR
    (role IN ('C', 'F')
      AND selection_revision IS NOT NULL AND selection_id IS NOT NULL)
  ),
  CHECK ((receipt_hash IS NULL) = (receipt_json IS NULL)),
  CHECK ((receipt_hash IS NULL) = (receipted_at IS NULL)),
  UNIQUE (transition_id, role, selection_revision)
) STRICT;
CREATE INDEX proposal_object_bindings_transition
  ON proposal_object_bindings(transition_id, role, selection_revision);

CREATE TABLE proposal_artifacts (
  digest TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'observed-inventory', 'protected-set'
  )),
  media_type TEXT NOT NULL CHECK (media_type = 'application/json'),
  bytes INTEGER NOT NULL CHECK (bytes >= 1),
  body_name TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  record_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  verified_at TEXT NOT NULL
) STRICT;

CREATE TABLE proposal_inventories (
  transition_id TEXT PRIMARY KEY
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  inventory_hash TEXT NOT NULL UNIQUE,
  protected_set_hash TEXT NOT NULL UNIQUE,
  inventory_artifact_digest TEXT NOT NULL UNIQUE
    REFERENCES proposal_artifacts(digest) ON DELETE RESTRICT,
  protected_artifact_digest TEXT NOT NULL UNIQUE
    REFERENCES proposal_artifacts(digest) ON DELETE RESTRICT,
  entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
  protected_count INTEGER NOT NULL
    CHECK (protected_count >= 0 AND protected_count <= entry_count),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE proposal_inventory_index (
  transition_id TEXT NOT NULL
    REFERENCES proposal_inventories(transition_id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  change_id TEXT NOT NULL,
  path TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'delete', 'replace')),
  before_kind TEXT NOT NULL CHECK (before_kind IN (
    'absent', 'directory', 'file', 'symlink', 'unsupported'
  )),
  after_kind TEXT NOT NULL CHECK (after_kind IN (
    'absent', 'directory', 'file', 'symlink', 'unsupported'
  )),
  protected INTEGER NOT NULL CHECK (protected IN (0, 1)),
  protection_reasons_json TEXT NOT NULL
    CHECK (json_valid(protection_reasons_json)),
  dependency_count INTEGER NOT NULL CHECK (dependency_count >= 0),
  change_hash TEXT NOT NULL,
  PRIMARY KEY (transition_id, ordinal),
  UNIQUE (transition_id, change_id),
  UNIQUE (transition_id, path)
) STRICT;
CREATE INDEX proposal_inventory_index_path
  ON proposal_inventory_index(transition_id, path, ordinal);
CREATE INDEX proposal_inventory_index_operation
  ON proposal_inventory_index(transition_id, operation, ordinal);
CREATE INDEX proposal_inventory_index_protected
  ON proposal_inventory_index(transition_id, protected, ordinal);

CREATE TABLE proposal_curation_tool_receipts (
  transition_id TEXT NOT NULL
    REFERENCES proposal_inventories(transition_id) ON DELETE RESTRICT,
  target_selection_revision INTEGER NOT NULL
    CHECK (target_selection_revision >= 1),
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  tool_call_id TEXT NOT NULL UNIQUE,
  actor_session_id TEXT NOT NULL,
  actor_turn_id TEXT NOT NULL,
  tool_name TEXT NOT NULL CHECK (tool_name IN (
    'changes.list', 'changes.stat', 'changes.read', 'changes.diff',
    'changes.promote', 'changes.publish_artifact',
    'changes.discard', 'changes.defer'
  )),
  binding_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_hash TEXT NOT NULL,
  receipt_hash TEXT NOT NULL UNIQUE,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (transition_id, target_selection_revision, sequence)
) STRICT;
CREATE INDEX proposal_curation_tool_receipts_actor_turn
  ON proposal_curation_tool_receipts(
    transition_id, target_selection_revision,
    actor_session_id, actor_turn_id, sequence
  );
CREATE INDEX proposal_curation_tool_receipts_tool
  ON proposal_curation_tool_receipts(
    transition_id, target_selection_revision, tool_name, sequence
  );

CREATE TABLE proposal_curation_decisions (
  decision_id TEXT PRIMARY KEY,
  transition_id TEXT NOT NULL,
  target_selection_revision INTEGER NOT NULL CHECK (
    target_selection_revision >= 1
  ),
  receipt_sequence INTEGER NOT NULL CHECK (receipt_sequence >= 0),
  tool_call_id TEXT NOT NULL UNIQUE
    REFERENCES proposal_curation_tool_receipts(tool_call_id)
      ON DELETE RESTRICT,
  decision_kind TEXT NOT NULL CHECK (
    decision_kind IN ('project', 'artifact')
  ),
  action TEXT NOT NULL CHECK (action IN (
    'promote', 'publish-artifact', 'discard', 'defer'
  )),
  scope TEXT NOT NULL CHECK (scope IN ('exact', 'prefix')),
  path TEXT NOT NULL,
  change_ids_json TEXT NOT NULL CHECK (json_valid(change_ids_json)),
  decision_hash TEXT NOT NULL UNIQUE,
  decision_json TEXT NOT NULL CHECK (json_valid(decision_json)),
  recorded_at TEXT NOT NULL,
  FOREIGN KEY (
    transition_id, target_selection_revision, receipt_sequence
  ) REFERENCES proposal_curation_tool_receipts(
    transition_id, target_selection_revision, sequence
  ) ON DELETE RESTRICT
) STRICT;
CREATE INDEX proposal_curation_decisions_revision
  ON proposal_curation_decisions(
    transition_id, target_selection_revision, receipt_sequence
  );
CREATE INDEX proposal_curation_decisions_path
  ON proposal_curation_decisions(
    transition_id, target_selection_revision, path, receipt_sequence
  );

CREATE TABLE proposal_state_records (
  transition_id TEXT NOT NULL
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  family TEXT NOT NULL CHECK (family IN (
    'status-transition', 'object-receipt', 'message', 'selection',
    'selection-objects', 'publication-manifest', 'publication-receipt',
    'final-inspection', 'verification', 'process-absence',
    'acknowledgement', 'failure', 'committed-command'
  )),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  record_id TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (transition_id, family, ordinal),
  UNIQUE (transition_id, family, record_id)
) STRICT;
CREATE UNIQUE INDEX proposal_state_records_identity
  ON proposal_state_records(family, record_id);

CREATE TABLE proposal_command_attempts (
  attempt_id TEXT PRIMARY KEY,
  transition_id TEXT NOT NULL
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  command_id TEXT NOT NULL,
  command_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'record-message', 'record-object', 'record-inventory',
    'record-selection', 'record-publication', 'record-final-inspection',
    'record-verification', 'record-process-absence',
    'mark-physical-ready', 'record-acknowledgement', 'settle', 'reject'
  )),
  attempt_json TEXT NOT NULL CHECK (json_valid(attempt_json)),
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'duplicate', 'rejected')),
  failure_class TEXT,
  observed_revision INTEGER NOT NULL CHECK (observed_revision >= 0),
  result_revision INTEGER NOT NULL CHECK (result_revision >= 0),
  attempted_at TEXT NOT NULL,
  UNIQUE (transition_id, ordinal),
  CHECK ((outcome = 'rejected') = (failure_class IS NOT NULL))
) STRICT;
CREATE INDEX proposal_command_attempts_command
  ON proposal_command_attempts(transition_id, command_id, ordinal);
CREATE INDEX proposal_command_attempts_kind
  ON proposal_command_attempts(transition_id, kind, ordinal);

CREATE TABLE proposal_selection_decisions (
  transition_id TEXT NOT NULL
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  selection_revision INTEGER NOT NULL CHECK (selection_revision >= 1),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  decision_kind TEXT NOT NULL CHECK (decision_kind IN ('project', 'artifact')),
  decision_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'promote', 'discard', 'defer', 'protected', 'publish-artifact'
  )),
  scope TEXT NOT NULL CHECK (scope IN ('exact', 'prefix')),
  path TEXT NOT NULL,
  change_count INTEGER NOT NULL CHECK (change_count >= 1),
  decision_hash TEXT NOT NULL,
  PRIMARY KEY (transition_id, selection_revision, ordinal),
  UNIQUE (transition_id, selection_revision, decision_id)
) STRICT;
CREATE INDEX proposal_selection_decisions_path
  ON proposal_selection_decisions(
    transition_id, selection_revision, path, ordinal
  );

CREATE TABLE proposal_message_deliveries (
  delivery_id TEXT PRIMARY KEY,
  transition_id TEXT NOT NULL
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  message_id TEXT NOT NULL,
  recipient_role TEXT NOT NULL CHECK (recipient_role IN ('producer', 'receiver')),
  recipient_session_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
  delivery_hash TEXT NOT NULL,
  delivery_json TEXT NOT NULL CHECK (json_valid(delivery_json)),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX proposal_message_deliveries_message
  ON proposal_message_deliveries(transition_id, message_id, recorded_at);
CREATE INDEX proposal_message_deliveries_attempt
  ON proposal_message_deliveries(transition_id, attempt_id, recorded_at);

CREATE TABLE proposal_settlements (
  settlement_id TEXT PRIMARY KEY,
  transition_id TEXT NOT NULL UNIQUE
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  settlement_hash TEXT NOT NULL UNIQUE,
  settlement_json TEXT NOT NULL CHECK (json_valid(settlement_json)),
  settled_at TEXT NOT NULL
) STRICT;

CREATE TABLE proposal_published_artifacts (
  transition_id TEXT PRIMARY KEY
    REFERENCES proposal_settlements(transition_id) ON DELETE RESTRICT,
  selection_id TEXT NOT NULL,
  publication_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  settled_at TEXT NOT NULL
) STRICT;

CREATE TABLE proposal_workflow_settlements (
  workflow_settlement_id TEXT PRIMARY KEY,
  transition_id TEXT NOT NULL UNIQUE
    REFERENCES proposal_settlements(transition_id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  accepted_object_id TEXT NOT NULL,
  settlement_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  settled_at TEXT NOT NULL
) STRICT;

CREATE TABLE proposal_recoveries (
  recovery_hash TEXT PRIMARY KEY,
  transition_id TEXT
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  classification TEXT NOT NULL CHECK (classification IN (
    'absent', 'resume-preparing', 'proposal-unresolved',
    'resume-curating', 'resume-settlement', 'accepted',
    'retained-rejected', 'unresolved-physical-work',
    'orphaned-physical-object'
  )),
  recovery_json TEXT NOT NULL CHECK (json_valid(recovery_json)),
  classified_at TEXT NOT NULL
) STRICT;
CREATE INDEX proposal_recoveries_transition
  ON proposal_recoveries(transition_id, classified_at, recovery_hash);

CREATE TABLE proposal_accepted_object_recoveries (
  recovery_hash TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  object_id TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (
    classification IN ('accepted', 'unresolved')
  ),
  recovery_json TEXT NOT NULL CHECK (json_valid(recovery_json)),
  classified_at TEXT NOT NULL
) STRICT;
CREATE INDEX proposal_accepted_object_recoveries_project
  ON proposal_accepted_object_recoveries(
    project_id, classified_at, recovery_hash
  );

CREATE TABLE proposal_retention_classifications (
  classification_id TEXT PRIMARY KEY,
  transition_id TEXT
    REFERENCES proposal_transitions(transition_id) ON DELETE RESTRICT,
  object_id TEXT NOT NULL,
  role TEXT CHECK (role IS NULL OR role IN ('Q', 'W', 'P', 'C', 'F')),
  classification TEXT NOT NULL CHECK (classification IN (
    'accepted', 'active-proposal', 'retained-rejected',
    'unresolved', 'orphaned'
  )),
  exists_now INTEGER NOT NULL CHECK (exists_now IN (0, 1)),
  read_only INTEGER CHECK (read_only IS NULL OR read_only IN (0, 1)),
  created_at TEXT NOT NULL,
  age_milliseconds INTEGER NOT NULL CHECK (age_milliseconds >= 0),
  logical_bytes TEXT,
  size_complete INTEGER NOT NULL CHECK (size_complete IN (0, 1)),
  recovery_hash TEXT
    REFERENCES proposal_recoveries(recovery_hash) ON DELETE RESTRICT,
  classification_hash TEXT NOT NULL,
  classified_at TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  UNIQUE (object_id, classification_hash)
) STRICT;
CREATE INDEX proposal_retention_latest
  ON proposal_retention_classifications(
    classification, classified_at, object_id
  );

CREATE TABLE proposal_storage_observations (
  observation_hash TEXT PRIMARY KEY,
  capacity_bytes TEXT NOT NULL,
  available_bytes TEXT NOT NULL,
  exhausted INTEGER NOT NULL CHECK (exhausted IN (0, 1)),
  observation_json TEXT NOT NULL CHECK (json_valid(observation_json)),
  observed_at TEXT NOT NULL
) STRICT;
CREATE INDEX proposal_storage_observations_time
  ON proposal_storage_observations(observed_at, observation_hash);

CREATE TABLE proposal_live_applications (
  application_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
    REFERENCES managed_projects(project_id) ON DELETE RESTRICT,
  transition_id TEXT NOT NULL UNIQUE
    REFERENCES proposal_settlements(transition_id) ON DELETE RESTRICT,
  accepted_lineage_hash TEXT NOT NULL,
  final_object_id TEXT NOT NULL,
  selection_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'applied', 'conflicted'
  )),
  semantic_revision INTEGER NOT NULL CHECK (semantic_revision >= 0),
  record_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, accepted_lineage_hash)
) STRICT;
CREATE INDEX proposal_live_applications_project
  ON proposal_live_applications(project_id, status, updated_at);

CREATE TABLE proposal_live_application_history (
  application_id TEXT NOT NULL
    REFERENCES proposal_live_applications(application_id) ON DELETE RESTRICT,
  semantic_revision INTEGER NOT NULL CHECK (semantic_revision >= 0),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'applied', 'conflicted'
  )),
  record_hash TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(application_id, semantic_revision)
) STRICT;
`;

export const WORKFLOW_RUN_DATABASE_SQL = String.raw`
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
  launch_authority TEXT NOT NULL CHECK (launch_authority IN ('model', 'user', 'rpc', 'schedule')),
  launch_origin_kind TEXT NOT NULL CHECK (launch_origin_kind IN ('interactive', 'schedule')),
  launch_mode TEXT CHECK (launch_mode IS NULL OR launch_mode IN ('await', 'async')),
  launch_session_id TEXT,
  launch_project_root TEXT,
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

CREATE TABLE run_capabilities (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  capability TEXT NOT NULL CHECK (capability IN ('read-project', 'proposal-write', 'host-command', 'mediated-network', 'human-input')),
  PRIMARY KEY (run_id, ordinal),
  UNIQUE (run_id, capability)
) STRICT;

CREATE TABLE presentation_groups (
  group_id TEXT PRIMARY KEY,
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
  UNIQUE (run_id, group_id),
  CHECK ((status = 'active') = (ended_at IS NULL)),
  CHECK (status = 'active' OR active_ordinal IS NULL),
  CHECK (status = 'active' OR next_ordinal IS NULL)
) STRICT;
CREATE INDEX presentation_groups_run_status
  ON presentation_groups(run_id, status, created_at, group_id);
CREATE UNIQUE INDEX presentation_groups_one_active
  ON presentation_groups(run_id) WHERE status = 'active';

CREATE TABLE presentation_items (
  group_id TEXT NOT NULL REFERENCES presentation_groups(group_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  item_key TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'completed', 'failed', 'skipped')),
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (group_id, ordinal),
  UNIQUE (group_id, item_key),
  CHECK ((status IN ('pending', 'active')) = (ended_at IS NULL))
) STRICT;
CREATE INDEX presentation_items_group_status
  ON presentation_items(group_id, status, ordinal);

CREATE TABLE invocation_resources (
  resource_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind = 'measurement-profile'),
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
  candidate_id TEXT REFERENCES candidates(candidate_id) DEFERRABLE INITIALLY DEFERRED,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, sequence),
  UNIQUE (run_id, revision)
) STRICT;
CREATE INDEX events_operation_sequence ON events(operation_id, sequence);
CREATE INDEX events_scope_sequence ON events(scope_id, sequence);
CREATE INDEX events_candidate_sequence ON events(candidate_id, sequence);

CREATE TABLE human_interactions (
  interaction_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('ask', 'apply')),
  status TEXT NOT NULL CHECK (status IN ('waiting', 'answered', 'approved', 'rejected')),
  challenge_hash TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  CHECK ((status = 'waiting') = (resolved_at IS NULL)),
  CHECK ((status = 'answered') = (response_json IS NOT NULL)),
  CHECK (kind = 'ask' OR status <> 'answered'),
  CHECK (kind = 'apply' OR status NOT IN ('approved', 'rejected'))
) STRICT;
CREATE INDEX human_interactions_run_status ON human_interactions(run_id, status, requested_at);

CREATE TABLE control_requests (
  request_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN (
    'pause', 'resume', 'stop', 'stop-effect', 'ask-response', 'apply-approve', 'apply-reject'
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
  kind TEXT NOT NULL CHECK (kind IN ('root', 'parallel-branch', 'map-item', 'candidate-body')),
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
    'parallel', 'map', 'agent', 'command', 'ask', 'measure', 'candidate',
    'verify', 'accept', 'reject', 'record-experiment', 'apply'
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
  call_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (scope_id, cursor),
  UNIQUE (run_id, path),
  UNIQUE (run_id, ordinal),
  UNIQUE (run_id, operation_id),
  CHECK (result_present = 1 OR result_json IS NULL),
  CHECK ((status = 'completed') = (result_present = 1)),
  CHECK ((status = 'failed') = (failure_json IS NOT NULL)),
  CHECK ((status IN ('completed', 'failed')) = (call_key IS NOT NULL)),
  CHECK ((status IN ('running', 'waiting')) = (ended_at IS NULL))
) STRICT;
CREATE INDEX operations_scope_cursor ON operations(scope_id, cursor);
CREATE INDEX operations_run_ordinal ON operations(run_id, ordinal);
CREATE INDEX operations_run_status ON operations(run_id, status, ordinal);

CREATE TABLE agent_handoffs (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  execution_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  instruction_hash TEXT NOT NULL,
  output_schema_hash TEXT NOT NULL,
  finish_schema_hash TEXT NOT NULL,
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
  object_id TEXT NOT NULL,
  fork_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  state TEXT NOT NULL CHECK (state IN ('mutable', 'dormant', 'retired')),
  authority_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  UNIQUE (run_id, scope_id)
) STRICT;

CREATE TABLE physical_workspace_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  owner_operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  checkpoint_operation_id TEXT NOT NULL,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  object_id TEXT NOT NULL,
  transition_id TEXT NOT NULL,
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

CREATE TABLE workspace_edges (
  edge_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('fork', 'derive', 'checkpoint', 'join', 'restore')),
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  parent_scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  child_scope_id TEXT REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  source_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  target_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL,
  edge_hash TEXT NOT NULL,
  UNIQUE (
    run_id, kind, operation_id, parent_scope_id, child_scope_id,
    source_checkpoint_id, target_checkpoint_id
  )
) STRICT;
CREATE INDEX workspace_edges_operation_kind
  ON workspace_edges(operation_id, kind, edge_id);

CREATE TABLE effect_settlements (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  semantic_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  completion_authority TEXT NOT NULL CHECK (completion_authority IN ('finish-work', 'host-effect')),
  replay_policy TEXT NOT NULL CHECK (replay_policy IN ('immutable', 'workspace', 'never')),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  post_workspace_checkpoint_id TEXT REFERENCES workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  settled_at TEXT NOT NULL,
  CHECK ((outcome = 'success') = (result_json IS NOT NULL)),
  CHECK ((outcome = 'failure') = (failure_json IS NOT NULL)),
  CHECK (outcome = 'success' OR replay_policy = 'never'),
  CHECK ((replay_policy = 'workspace') = (post_workspace_checkpoint_id IS NOT NULL))
) STRICT;
CREATE INDEX effect_settlements_run_time ON effect_settlements(run_id, settled_at, operation_id);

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
  effect TEXT NOT NULL CHECK (effect IN ('agent', 'command', 'measurement', 'verification', 'apply')),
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
    'launch', 'workspace', 'checkpoint', 'candidate', 'pre-apply', 'replay'
  )),
  target_lifecycle TEXT NOT NULL CHECK (target_lifecycle IN ('active', 'retained')),
  target_name TEXT NOT NULL,
  requested_read_only INTEGER NOT NULL CHECK (requested_read_only IN (0, 1)),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN (
    'launch', 'operation', 'workspace-epoch', 'checkpoint', 'candidate', 'apply', 'run-deletion'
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
CREATE UNIQUE INDEX subvolume_actions_pending_delete
  ON subvolume_actions(run_id, object_id) WHERE kind = 'delete' AND state = 'pending';
CREATE INDEX subvolume_actions_run_state
  ON subvolume_actions(run_id, state, intent_at, action_id);

CREATE TABLE subvolume_objects (
  object_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  role TEXT NOT NULL CHECK (role IN (
    'launch', 'workspace', 'checkpoint', 'candidate', 'pre-apply', 'replay'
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

CREATE TABLE workspace_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id TEXT NOT NULL,
  source_epoch INTEGER NOT NULL CHECK (source_epoch >= 1),
  source_object_id TEXT NOT NULL REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  mutation_head TEXT NOT NULL,
  checkpoint_object_id TEXT NOT NULL UNIQUE REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  lineage_hash TEXT,
  write_scope_hash TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX workspace_checkpoints_operation_created ON workspace_checkpoints(operation_id, created_at);

CREATE TABLE workspace_checkpoint_path_states (
  checkpoint_id TEXT NOT NULL REFERENCES workspace_checkpoints(checkpoint_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  path TEXT NOT NULL,
  launch_fingerprint_json TEXT NOT NULL CHECK (json_valid(launch_fingerprint_json)),
  launch_fingerprint_hash TEXT NOT NULL,
  final_fingerprint_json TEXT NOT NULL CHECK (json_valid(final_fingerprint_json)),
  final_fingerprint_hash TEXT NOT NULL,
  last_mutation_id TEXT NOT NULL,
  PRIMARY KEY (checkpoint_id, ordinal),
  UNIQUE (checkpoint_id, path)
) STRICT;

CREATE TABLE scope_calls (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  cursor INTEGER NOT NULL CHECK (cursor >= 0),
  previous_call_key TEXT NOT NULL,
  semantic_key TEXT NOT NULL,
  call_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  completion_authority TEXT NOT NULL CHECK (completion_authority IN ('finish-work', 'host-effect', 'structural-join')),
  replay_policy TEXT NOT NULL CHECK (replay_policy IN ('immutable', 'workspace', 'never')),
  result_hash TEXT NOT NULL,
  post_workspace_checkpoint_id TEXT REFERENCES workspace_checkpoints(checkpoint_id) DEFERRABLE INITIALLY DEFERRED,
  source_run_id TEXT,
  source_operation_id TEXT,
  source_scope_path TEXT,
  source_cursor INTEGER CHECK (source_cursor IS NULL OR source_cursor >= 0),
  source_call_key TEXT,
  committed_at TEXT NOT NULL,
  UNIQUE (scope_id, cursor),
  UNIQUE (run_id, call_key),
  CHECK ((source_run_id IS NULL) = (source_operation_id IS NULL)),
  CHECK ((source_run_id IS NULL) = (source_scope_path IS NULL)),
  CHECK ((source_run_id IS NULL) = (source_cursor IS NULL)),
  CHECK ((source_run_id IS NULL) = (source_call_key IS NULL))
) STRICT;
CREATE INDEX scope_calls_scope_cursor ON scope_calls(scope_id, cursor);
CREATE INDEX scope_calls_source ON scope_calls(source_run_id, source_scope_path, source_cursor);

CREATE TABLE structural_joins (
  operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  cursor INTEGER NOT NULL CHECK (cursor >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('parallel', 'map', 'candidate')),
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

CREATE TABLE candidate_workspaces (
  workspace_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  candidate_operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  body_scope_id TEXT NOT NULL UNIQUE REFERENCES scopes(scope_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  parent_candidate_id TEXT REFERENCES candidates(candidate_id) DEFERRABLE INITIALLY DEFERRED,
  state TEXT NOT NULL CHECK (state IN ('planned', 'mutable', 'frozen', 'abandoned')),
  base_object_id TEXT NOT NULL REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  base_lineage_hash TEXT NOT NULL,
  inherited_mutation_head TEXT NOT NULL,
  write_scope_json TEXT NOT NULL CHECK (json_valid(write_scope_json)),
  write_scope_hash TEXT NOT NULL,
  initial_action_id TEXT NOT NULL UNIQUE,
  initial_object_id TEXT NOT NULL UNIQUE,
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  created_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK ((state IN ('planned', 'mutable')) = (ended_at IS NULL)),
  CHECK ((state = 'abandoned') = (failure_json IS NOT NULL))
) STRICT;

CREATE TABLE workspace_epochs (
  workspace_id TEXT NOT NULL REFERENCES candidate_workspaces(workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  object_id TEXT NOT NULL UNIQUE REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  base_object_id TEXT NOT NULL REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  inherited_mutation_head TEXT NOT NULL,
  current_mutation_head TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'retired', 'frozen', 'abandoned')),
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  created_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (workspace_id, epoch),
  UNIQUE (run_id, object_id),
  CHECK ((state = 'active') = (ended_at IS NULL)),
  CHECK ((state = 'abandoned') = (failure_json IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX workspace_epochs_one_active
  ON workspace_epochs(workspace_id) WHERE state = 'active';

CREATE TABLE workspace_mutations (
  mutation_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id TEXT NOT NULL REFERENCES candidate_workspaces(workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  execution_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) DEFERRABLE INITIALLY DEFERRED,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL CHECK (tool_name IN ('edit', 'write', 'delete_file')),
  request_hash TEXT NOT NULL,
  parent_head TEXT NOT NULL,
  result_head TEXT NOT NULL,
  path TEXT NOT NULL,
  steps_json TEXT NOT NULL CHECK (json_valid(steps_json)),
  before_fingerprint_json TEXT NOT NULL CHECK (json_valid(before_fingerprint_json)),
  before_fingerprint_hash TEXT NOT NULL,
  after_fingerprint_json TEXT NOT NULL CHECK (json_valid(after_fingerprint_json)),
  after_fingerprint_hash TEXT NOT NULL,
  postimage_path TEXT,
  response_json TEXT NOT NULL CHECK (json_valid(response_json)),
  response_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'quarantined')),
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  intent_at TEXT NOT NULL,
  committed_at TEXT,
  quarantined_at TEXT,
  UNIQUE (run_id, execution_id, tool_call_id),
  UNIQUE (workspace_id, result_head),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epochs(workspace_id, epoch)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (
    (state = 'pending' AND failure_json IS NULL AND committed_at IS NULL AND quarantined_at IS NULL)
    OR
    (state = 'committed' AND failure_json IS NULL AND committed_at IS NOT NULL AND quarantined_at IS NULL)
    OR
    (state = 'quarantined' AND failure_json IS NOT NULL AND committed_at IS NULL AND quarantined_at IS NOT NULL)
  )
) STRICT;
CREATE INDEX workspace_mutations_workspace_state
  ON workspace_mutations(workspace_id, state, intent_at, mutation_id);

CREATE TABLE workspace_path_states (
  workspace_id TEXT NOT NULL REFERENCES candidate_workspaces(workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  path TEXT NOT NULL,
  launch_fingerprint_json TEXT NOT NULL CHECK (json_valid(launch_fingerprint_json)),
  launch_fingerprint_hash TEXT NOT NULL,
  final_fingerprint_json TEXT NOT NULL CHECK (json_valid(final_fingerprint_json)),
  final_fingerprint_hash TEXT NOT NULL,
  last_mutation_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, path)
) STRICT;

CREATE TABLE candidate_workspace_lanes (
  workspace_id TEXT NOT NULL REFERENCES candidate_workspaces(workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  group_operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  lane_key TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, group_operation_id)
) STRICT;

CREATE TABLE candidates (
  candidate_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES candidate_workspaces(workspace_id) DEFERRABLE INITIALLY DEFERRED,
  body_scope_id TEXT NOT NULL UNIQUE REFERENCES scopes(scope_id) DEFERRABLE INITIALLY DEFERRED,
  parent_candidate_id TEXT REFERENCES candidates(candidate_id) DEFERRABLE INITIALLY DEFERRED,
  final_object_id TEXT NOT NULL UNIQUE REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  mutation_head TEXT NOT NULL,
  lineage_hash TEXT NOT NULL,
  write_scope_hash TEXT NOT NULL,
  output_json TEXT NOT NULL CHECK (json_valid(output_json)),
  output_hash TEXT NOT NULL,
  authority_artifact_digest TEXT NOT NULL REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  changes_artifact_digest TEXT NOT NULL REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  frozen_at TEXT NOT NULL
) STRICT;
CREATE INDEX candidates_run_frozen ON candidates(run_id, frozen_at, candidate_id);

CREATE TABLE candidate_path_states (
  candidate_id TEXT NOT NULL REFERENCES candidates(candidate_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  path TEXT NOT NULL,
  launch_fingerprint_json TEXT NOT NULL CHECK (json_valid(launch_fingerprint_json)),
  launch_fingerprint_hash TEXT NOT NULL,
  final_fingerprint_json TEXT NOT NULL CHECK (json_valid(final_fingerprint_json)),
  final_fingerprint_hash TEXT NOT NULL,
  last_mutation_id TEXT NOT NULL,
  PRIMARY KEY (candidate_id, ordinal),
  UNIQUE (candidate_id, path)
) STRICT;

CREATE TABLE metric_sets (
  metric_set_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  authority_id TEXT NOT NULL,
  source_site TEXT NOT NULL,
  occurrence INTEGER NOT NULL CHECK (occurrence >= 0),
  policy_json TEXT NOT NULL CHECK (json_valid(policy_json)),
  policy_hash TEXT NOT NULL,
  sampling_json TEXT NOT NULL CHECK (json_valid(sampling_json)),
  sampling_hash TEXT NOT NULL,
  states_json TEXT NOT NULL CHECK (json_valid(states_json)),
  state_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, authority_id),
  UNIQUE (run_id, source_site, occurrence)
) STRICT;
CREATE INDEX metric_sets_run_created ON metric_sets(run_id, created_at, metric_set_id);

CREATE TABLE workflow_measurements (
  measurement_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  metric_set_id TEXT NOT NULL REFERENCES metric_sets(metric_set_id) DEFERRABLE INITIALLY DEFERRED,
  profile_json TEXT NOT NULL CHECK (json_valid(profile_json)),
  profile_hash TEXT NOT NULL,
  command_hash TEXT NOT NULL,
  environment_json TEXT NOT NULL CHECK (json_valid(environment_json)),
  environment_hash TEXT NOT NULL,
  workspace_object_id TEXT NOT NULL REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  workspace_authority_hash TEXT NOT NULL,
  candidate_id TEXT REFERENCES candidates(candidate_id) DEFERRABLE INITIALLY DEFERRED,
  binding_hash TEXT NOT NULL,
  delta_json TEXT NOT NULL CHECK (json_valid(delta_json)),
  observations_json TEXT NOT NULL CHECK (json_valid(observations_json)),
  artifact_digest TEXT NOT NULL REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  diagnostics_artifact_digest TEXT REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  samples_json TEXT NOT NULL CHECK (json_valid(samples_json)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX workflow_measurements_metric_created
  ON workflow_measurements(metric_set_id, created_at, measurement_id);
CREATE INDEX workflow_measurements_candidate ON workflow_measurements(candidate_id, measurement_id);

CREATE TABLE candidate_measurements (
  measurement_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  candidate_id TEXT NOT NULL UNIQUE REFERENCES candidates(candidate_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  binding_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at TEXT NOT NULL,
  finalized_at TEXT,
  CHECK ((status = 'pending') = (finalized_at IS NULL))
) STRICT;

CREATE TABLE workflow_experiments (
  experiment_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  candidate_id TEXT NOT NULL UNIQUE REFERENCES candidate_dispositions(candidate_id) DEFERRABLE INITIALLY DEFERRED,
  measurement_id TEXT NOT NULL UNIQUE REFERENCES workflow_measurements(measurement_id) DEFERRABLE INITIALLY DEFERRED,
  disposition TEXT NOT NULL CHECK (disposition IN ('accepted', 'rejected')),
  learned TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  artifact_digest TEXT NOT NULL REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX workflow_experiments_run_created ON workflow_experiments(run_id, created_at, experiment_id);

CREATE TABLE candidate_verifications (
  verification_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  candidate_id TEXT NOT NULL REFERENCES candidates(candidate_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'blocked')),
  binding_hash TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  artifact_digest TEXT NOT NULL REFERENCES artifacts(digest) DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX candidate_verifications_candidate_created ON candidate_verifications(candidate_id, created_at);

CREATE TABLE candidate_dispositions (
  candidate_id TEXT PRIMARY KEY REFERENCES candidates(candidate_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  disposition TEXT NOT NULL CHECK (disposition IN ('accepted', 'rejected', 'discarded', 'abandoned')),
  authority_hash TEXT NOT NULL,
  verification_id TEXT REFERENCES candidate_verifications(verification_id) DEFERRABLE INITIALLY DEFERRED,
  measurement_id TEXT REFERENCES candidate_measurements(measurement_id) DEFERRABLE INITIALLY DEFERRED,
  reason_json TEXT CHECK (reason_json IS NULL OR json_valid(reason_json)),
  disposed_at TEXT NOT NULL,
  CHECK (disposition <> 'accepted' OR verification_id IS NOT NULL),
  CHECK (disposition = 'accepted' OR reason_json IS NOT NULL)
) STRICT;

CREATE TABLE candidate_applies (
  receipt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  candidate_id TEXT NOT NULL UNIQUE REFERENCES candidate_dispositions(candidate_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  approval_id TEXT NOT NULL,
  pre_apply_object_id TEXT NOT NULL REFERENCES subvolume_objects(object_id) DEFERRABLE INITIALLY DEFERRED,
  verification_binding_hash TEXT NOT NULL,
  authority_hash TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

`;
