ALTER TABLE members ADD COLUMN soul_text TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE members ADD COLUMN soul_sync_status TEXT NOT NULL DEFAULT 'local';
--> statement-breakpoint
ALTER TABLE members ADD COLUMN quota_text TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN hub_status_text TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN synced_at INTEGER;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN direct_member_id INTEGER;
--> statement-breakpoint
CREATE TABLE approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  member_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  decision_note TEXT NOT NULL DEFAULT '',
  relay_status TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  assignee_member_id INTEGER,
  status TEXT NOT NULL DEFAULT 'todo',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
