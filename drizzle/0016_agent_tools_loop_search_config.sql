ALTER TABLE sessions ADD COLUMN tools_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN tools_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN tool_trace TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN tool_trace TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE tool_config (
  id INTEGER PRIMARY KEY,
  search_provider TEXT NOT NULL DEFAULT '',
  search_key_cipher TEXT,
  search_key_iv TEXT,
  search_key_enc_key TEXT,
  search_last_ok_at INTEGER,
  search_last_error TEXT,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO tool_config (id, search_provider, updated_at) VALUES (1, '', 0);
