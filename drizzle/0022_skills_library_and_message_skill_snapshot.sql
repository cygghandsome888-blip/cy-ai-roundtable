CREATE TABLE skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  triggers TEXT NOT NULL DEFAULT '[]',
  instructions TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'skill',
  pipeline_template TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX skills_name_unique ON skills (name);
--> statement-breakpoint
CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN skill_id INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN skill_name TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN skill_id INTEGER;
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN skill_auto INTEGER NOT NULL DEFAULT 1;
