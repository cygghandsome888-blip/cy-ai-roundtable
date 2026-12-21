ALTER TABLE hub_dispatches ADD COLUMN assembled_at integer;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN upload_done_at integer;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN post_started_at integer;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN first_reply_at integer;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN landed_at integer;
