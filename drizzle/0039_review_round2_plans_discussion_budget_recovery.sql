ALTER TABLE plan_runs ADD COLUMN pause_reason TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN config_version INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN attachment_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN quotes_json TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN chain_mode TEXT NOT NULL DEFAULT 'auto';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN context_scope TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN skill_id INTEGER;
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN skill_auto INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN model_selections TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN skill_id INTEGER;
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN skill_auto INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN context_scope TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN attachment_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN quotes_json TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN reply_message_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN failed_member_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN request_key TEXT;
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN lease_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE discussion_runs ADD COLUMN context_scope TEXT NOT NULL DEFAULT 'topic';
--> statement-breakpoint
ALTER TABLE discussion_runs ADD COLUMN material_message_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE discussion_runs ADD COLUMN topic_message_id INTEGER;
--> statement-breakpoint
ALTER TABLE discussion_turns ADD COLUMN reserved_tokens INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE discussion_turns ADD COLUMN budget_settled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE checkpoints ADD COLUMN kind TEXT NOT NULL DEFAULT 'summary';
--> statement-breakpoint
UPDATE checkpoints SET kind = 'bookmark' WHERE summary_text = '' OR summary_up_to_message_id IS NULL;
--> statement-breakpoint
ALTER TABLE blob_gc_queue ADD COLUMN next_attempt_at INTEGER;
