ALTER TABLE plan_steps ADD COLUMN output_mode TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN saving_from_status TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE message_executions ADD COLUMN plan_counted_at INTEGER;
--> statement-breakpoint
UPDATE message_executions SET plan_counted_at = COALESCE(settled_at, updated_at)
WHERE plan_id IS NOT NULL AND status IN ('replied', 'failed')
  AND (plan_step_id IS NULL OR plan_step_id NOT IN (SELECT id FROM plan_steps WHERE status = 'running'));
