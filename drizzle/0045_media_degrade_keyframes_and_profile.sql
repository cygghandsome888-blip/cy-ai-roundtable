ALTER TABLE attachments ADD COLUMN media_profile TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE attachment_keyframes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attachment_id INTEGER NOT NULL,
  time_seconds REAL NOT NULL,
  time_bucket INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX attachment_keyframes_unique ON attachment_keyframes (attachment_id, time_bucket);
--> statement-breakpoint
CREATE INDEX attachment_keyframes_attachment_idx ON attachment_keyframes (attachment_id, time_seconds);
