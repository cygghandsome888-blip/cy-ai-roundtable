ALTER TABLE members ADD COLUMN api_key_cipher TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_key_iv TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_key_enc_key TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_key_endpoint_url TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_direct_last_ok_at INTEGER;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_direct_last_error TEXT;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_reasoning_effort TEXT NOT NULL DEFAULT 'high';
--> statement-breakpoint
CREATE TABLE direct_dispatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_message_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  model_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX direct_dispatches_status_idx ON direct_dispatches (status, id);
--> statement-breakpoint
CREATE INDEX direct_dispatches_message_idx ON direct_dispatches (user_message_id);
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN attachments_synced_at INTEGER;
