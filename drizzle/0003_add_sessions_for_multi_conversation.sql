CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '新会话',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN session_id INTEGER;
--> statement-breakpoint
CREATE INDEX messages_session_id_idx ON messages (session_id, id);
