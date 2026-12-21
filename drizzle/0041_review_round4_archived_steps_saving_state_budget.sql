ALTER TABLE plan_steps ADD COLUMN archived_at INTEGER;
--> statement-breakpoint
UPDATE plan_steps SET archived_at = updated_at WHERE step_index < 0 AND status = 'cancelled';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN saving_token TEXT;
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN saving_lease_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE message_executions ADD COLUMN image_count INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE discussion_runs ADD COLUMN budget_paused_phase TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE discussion_runs SET budget_paused_phase = phase WHERE budget_status = 'paused';
