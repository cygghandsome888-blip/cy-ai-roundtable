CREATE TABLE discussion_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  topic TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  phase TEXT NOT NULL DEFAULT 'opening',
  current_round INTEGER NOT NULL DEFAULT 0,
  total_rounds INTEGER NOT NULL DEFAULT 3,
  member_ids TEXT NOT NULL DEFAULT '[]',
  roles TEXT NOT NULL DEFAULT '{}',
  host_member_id INTEGER,
  focus_question TEXT NOT NULL DEFAULT '',
  steer_notes TEXT NOT NULL DEFAULT '[]',
  end_reason TEXT NOT NULL DEFAULT '',
  token_budget INTEGER NOT NULL DEFAULT 300000,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  tokens_estimated INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  deadline_at INTEGER,
  summary_message_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE discussion_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discussion_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 0,
  member_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  user_message_id INTEGER,
  reply_message_id INTEGER,
  vote TEXT NOT NULL DEFAULT '',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX discussion_runs_session_idx ON discussion_runs (session_id, id);
--> statement-breakpoint
CREATE INDEX discussion_turns_discussion_idx ON discussion_turns (discussion_id, id);
