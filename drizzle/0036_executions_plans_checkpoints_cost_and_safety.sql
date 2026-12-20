ALTER TABLE sessions ADD COLUMN summary_request_id TEXT;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN summary_source_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN draft_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN cost_budget_tokens INTEGER;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN plan_mode_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN client_request_key TEXT;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN request_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE UNIQUE INDEX messages_client_request_unique ON messages (session_id, client_request_key) WHERE client_request_key IS NOT NULL;
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN decision_id TEXT;
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN decision_sync_status TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN decision_sync_error TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX approvals_decision_id_unique ON approvals (decision_id) WHERE decision_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN execution_id INTEGER;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN message_revision INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN execution_id INTEGER;
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN message_revision INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE attachments ADD COLUMN claim_key TEXT;
--> statement-breakpoint
ALTER TABLE attachments ADD COLUMN claimed_at INTEGER;
--> statement-breakpoint
CREATE INDEX attachments_claim_key_idx ON attachments (claim_key);
--> statement-breakpoint
ALTER TABLE summary_versions ADD COLUMN request_id TEXT;
--> statement-breakpoint
ALTER TABLE summary_versions ADD COLUMN source_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN client_request_key TEXT;
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN request_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN lease_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX queued_sends_client_request_unique ON queued_sends (session_id, client_request_key) WHERE client_request_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX queued_sends_status_session_idx ON queued_sends (status, session_id, id);
--> statement-breakpoint
ALTER TABLE chain_runs ADD COLUMN source_queued_send_id INTEGER;
--> statement-breakpoint
ALTER TABLE chain_runs ADD COLUMN source_client_key TEXT;
--> statement-breakpoint
ALTER TABLE chain_runs ADD COLUMN plan_id INTEGER;
--> statement-breakpoint
ALTER TABLE chain_runs ADD COLUMN budget_tokens INTEGER;
--> statement-breakpoint
ALTER TABLE chain_runs ADD COLUMN reserved_tokens INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX chain_runs_source_queued_unique ON chain_runs (source_queued_send_id) WHERE source_queued_send_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX chain_runs_source_client_unique ON chain_runs (session_id, source_client_key) WHERE source_client_key IS NOT NULL;
--> statement-breakpoint
ALTER TABLE discussion_runs ADD COLUMN reserved_tokens INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE discussion_runs ADD COLUMN budget_status TEXT NOT NULL DEFAULT 'ok';
--> statement-breakpoint
CREATE TABLE message_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_message_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  attempt INTEGER NOT NULL DEFAULT 1,
  route TEXT NOT NULL DEFAULT 'pending',
  status TEXT NOT NULL DEFAULT 'pending',
  source_key TEXT,
  reply_message_id INTEGER,
  error TEXT,
  tools_enabled INTEGER NOT NULL DEFAULT 0,
  estimated_input_tokens INTEGER NOT NULL DEFAULT 0,
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  actual_input_tokens INTEGER,
  actual_output_tokens INTEGER,
  actual_total_tokens INTEGER,
  plan_id INTEGER,
  plan_step_id INTEGER,
  chain_step_id INTEGER,
  discussion_turn_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  settled_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX message_executions_source_key_unique ON message_executions (source_key) WHERE source_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX message_executions_attempt_unique ON message_executions (user_message_id, member_id, revision, attempt);
--> statement-breakpoint
CREATE INDEX message_executions_message_idx ON message_executions (user_message_id, member_id, id);
--> statement-breakpoint
CREATE INDEX message_executions_session_status_idx ON message_executions (session_id, status, id);
--> statement-breakpoint
CREATE INDEX message_executions_member_status_idx ON message_executions (member_id, status, id);
--> statement-breakpoint
CREATE TABLE approval_decision_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id INTEGER NOT NULL,
  decision_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  sync_status TEXT NOT NULL DEFAULT 'pending',
  sync_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX approval_decision_events_decision_unique ON approval_decision_events (decision_id);
--> statement-breakpoint
CREATE UNIQUE INDEX approval_decision_events_approval_unique ON approval_decision_events (approval_id);
--> statement-breakpoint
CREATE INDEX approval_decision_events_sync_idx ON approval_decision_events (sync_status, id);
--> statement-breakpoint
CREATE TABLE blob_gc_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blob_key TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX blob_gc_queue_active_unique ON blob_gc_queue (blob_key) WHERE status IN ('pending', 'failed');
--> statement-breakpoint
CREATE INDEX blob_gc_queue_status_idx ON blob_gc_queue (status, id);
--> statement-breakpoint
CREATE TABLE plan_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '执行计划',
  goal TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  source_content TEXT NOT NULL DEFAULT '',
  budget_tokens INTEGER,
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  actual_tokens INTEGER NOT NULL DEFAULT 0,
  chain_id INTEGER,
  discussion_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX plan_runs_session_status_idx ON plan_runs (session_id, status, id);
--> statement-breakpoint
CREATE TABLE plan_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  step_index INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  instruction TEXT NOT NULL DEFAULT '',
  member_ids TEXT NOT NULL DEFAULT '[]',
  tools_enabled INTEGER NOT NULL DEFAULT 0,
  expected_output TEXT NOT NULL DEFAULT '',
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  user_message_id INTEGER,
  reply_message_id INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX plan_steps_plan_idx ON plan_steps (plan_id, step_index, id);
--> statement-breakpoint
CREATE TABLE checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '检查点',
  note TEXT NOT NULL DEFAULT '',
  message_id INTEGER,
  summary_version INTEGER,
  summary_text TEXT NOT NULL DEFAULT '',
  summary_up_to_message_id INTEGER,
  plan_id INTEGER,
  chain_id INTEGER,
  evidence_message_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX checkpoints_session_idx ON checkpoints (session_id, id);
--> statement-breakpoint
CREATE INDEX messages_host_status_idx ON messages (host_status, id);
--> statement-breakpoint
CREATE INDEX messages_session_host_idx ON messages (session_id, host_status, id);
--> statement-breakpoint
CREATE INDEX direct_dispatches_execution_idx ON direct_dispatches (execution_id);
--> statement-breakpoint
CREATE INDEX hub_dispatches_execution_idx ON hub_dispatches (execution_id);
