DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'ai',
  provider_type TEXT NOT NULL DEFAULT 'other',
  model_name TEXT NOT NULL DEFAULT '',
  endpoint_url TEXT,
  connection_status TEXT NOT NULL DEFAULT 'pending',
  enabled INTEGER NOT NULL DEFAULT 1,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  is_host INTEGER NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#64748b',
  symbol TEXT NOT NULL DEFAULT 'A',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_type TEXT NOT NULL,
  member_id INTEGER,
  sender_name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  target_member_ids TEXT NOT NULL DEFAULT '[]',
  host_status TEXT,
  reply_to_id INTEGER,
  created_at INTEGER NOT NULL
);
