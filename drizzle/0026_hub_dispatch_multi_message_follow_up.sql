ALTER TABLE hub_dispatches ADD COLUMN hub_last_reply_message_id INTEGER;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN last_reply_at INTEGER;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN follow_up_closed_at INTEGER;
