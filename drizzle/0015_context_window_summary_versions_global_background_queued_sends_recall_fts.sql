ALTER TABLE members ADD COLUMN usage_calibration REAL NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN usage_calibration_samples INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN recall_message_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
CREATE TABLE global_context (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO global_context (id, text, updated_at) VALUES (1, '', 0);
--> statement-breakpoint
CREATE TABLE summary_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  version INTEGER NOT NULL,
  summary TEXT NOT NULL,
  up_to_message_id INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'manager',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX summary_versions_session_idx ON summary_versions (session_id, version);
--> statement-breakpoint
INSERT INTO summary_versions (session_id, version, summary, up_to_message_id, source, created_at)
SELECT id, 1, context_summary, summary_up_to_message_id, 'existing', COALESCE(summary_updated_at, updated_at)
FROM sessions
WHERE context_summary <> '' AND summary_up_to_message_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE queued_sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  target_member_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  sent_message_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX queued_sends_session_status_idx ON queued_sends (session_id, status, id);
--> statement-breakpoint
CREATE VIRTUAL TABLE messages_fts USING fts5(content, sender_name, tokenize='trigram');
--> statement-breakpoint
INSERT INTO messages_fts (rowid, content, sender_name) SELECT id, content, sender_name FROM messages;
--> statement-breakpoint
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, content, sender_name) VALUES (new.id, new.content, new.sender_name);
END;
--> statement-breakpoint
CREATE TRIGGER messages_fts_update AFTER UPDATE OF content, sender_name ON messages BEGIN
  UPDATE messages_fts SET content = new.content, sender_name = new.sender_name WHERE rowid = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
END;
