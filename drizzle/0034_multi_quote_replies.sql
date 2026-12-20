ALTER TABLE messages ADD COLUMN quotes_json TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE queued_sends ADD COLUMN quotes_json TEXT NOT NULL DEFAULT '';
