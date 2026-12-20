ALTER TABLE sessions ADD COLUMN pinned_context text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN context_summary text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN summary_up_to_message_id integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN summary_updated_at integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN summary_status text NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN summary_requested_up_to_message_id integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN context_scope text NOT NULL DEFAULT 'full';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN context_warn_tokens integer NOT NULL DEFAULT 60000;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN context_compact_tokens integer NOT NULL DEFAULT 100000;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN context_scope text NOT NULL DEFAULT 'full';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN context_snapshot text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN context_estimated_tokens integer;
