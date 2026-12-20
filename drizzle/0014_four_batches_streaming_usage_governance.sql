ALTER TABLE members ADD COLUMN api_direct_last_ms integer;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_direct_avg_ms integer;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_direct_success_count integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_direct_fail_count integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN api_direct_last_fail_at integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN pinned integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN archived_at integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN draft_text text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN draft_target_ids text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN debate_enabled integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN template_name text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN usage_input_tokens integer;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN usage_output_tokens integer;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN usage_total_tokens integer;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN duration_ms integer;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN route text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN reasoning_text text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN is_partial integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN round_kind text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN picked_at integer;
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN partial_content text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN reasoning_content text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN stage text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN reply_message_id integer;
--> statement-breakpoint
ALTER TABLE attachments ADD COLUMN origin text NOT NULL DEFAULT '';
