CREATE TABLE image_regen_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  intent TEXT NOT NULL DEFAULT '',
  only_if_not_regenerated INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX image_regen_jobs_status_idx ON image_regen_jobs (status, lease_expires_at);
--> statement-breakpoint
CREATE UNIQUE INDEX image_regen_jobs_active_idx ON image_regen_jobs (message_id, intent) WHERE status IN ('pending', 'processing');
