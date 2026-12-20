CREATE TABLE IF NOT EXISTS member_session_context (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'shadow',
  watermark_message_id INTEGER,
  summary_text TEXT NOT NULL DEFAULT '',
  summary_up_to_message_id INTEGER,
  summary_version INTEGER NOT NULL DEFAULT 0,
  window_tokens INTEGER,
  budget_tokens INTEGER,
  tier INTEGER NOT NULL DEFAULT 0,
  route TEXT NOT NULL DEFAULT '',
  channel_id INTEGER,
  last_dispatch_message_id INTEGER,
  last_assembly_hash TEXT NOT NULL DEFAULT '',
  last_assembly_chars INTEGER NOT NULL DEFAULT 0,
  last_estimated_tokens INTEGER NOT NULL DEFAULT 0,
  dispatch_count INTEGER NOT NULL DEFAULT 0,
  shadow_check_count INTEGER NOT NULL DEFAULT 0,
  shadow_diff_count INTEGER NOT NULL DEFAULT 0,
  last_shadow_diff TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS member_session_context_member_session_idx ON member_session_context (member_id, session_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS context_dispatch_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  user_message_id INTEGER NOT NULL,
  route TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  assembly_hash TEXT NOT NULL DEFAULT '',
  assembly_chars INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  window_tokens INTEGER,
  budget_tokens INTEGER,
  tier INTEGER NOT NULL DEFAULT 0,
  watermark_before INTEGER,
  watermark_after INTEGER,
  summary_up_to_message_id INTEGER,
  context_message_ids TEXT NOT NULL DEFAULT '[]',
  shadow_match INTEGER NOT NULL DEFAULT 1,
  shadow_diff TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS context_dispatch_snapshots_unique_idx ON context_dispatch_snapshots (user_message_id, member_id, assembly_hash);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS context_dispatch_snapshots_member_session_idx ON context_dispatch_snapshots (member_id, session_id, id);
