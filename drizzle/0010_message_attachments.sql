CREATE TABLE attachments (
  id integer PRIMARY KEY AUTOINCREMENT,
  message_id integer,
  session_id integer,
  blob_key text NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL,
  kind text NOT NULL DEFAULT 'file',
  text_content text NOT NULL DEFAULT '',
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX attachments_message_id_idx ON attachments (message_id);
