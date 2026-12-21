CREATE TABLE IF NOT EXISTS attachment_upload_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  upload_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data_base64 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS attachment_upload_chunks_unique
  ON attachment_upload_chunks (session_id, upload_id, chunk_index);
