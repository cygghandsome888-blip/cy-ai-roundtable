ALTER TABLE messages ADD COLUMN quote_message_id INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN quote_sender_name TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN quote_excerpt TEXT NOT NULL DEFAULT '';
