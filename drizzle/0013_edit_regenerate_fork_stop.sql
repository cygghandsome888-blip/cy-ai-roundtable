ALTER TABLE messages ADD COLUMN superseded_at INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN edit_history TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN forked_from_session_id INTEGER;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN forked_from_message_id INTEGER;
