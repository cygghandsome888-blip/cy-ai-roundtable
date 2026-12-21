CREATE TABLE agents_config_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  member_id INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'save',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX agents_config_versions_unique ON agents_config_versions (scope, member_id, kind, version);
--> statement-breakpoint
CREATE INDEX agents_config_versions_lookup_idx ON agents_config_versions (scope, member_id, kind, version);
--> statement-breakpoint
ALTER TABLE plan_steps ADD COLUMN reusable_execution_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
UPDATE plan_steps SET reusable_execution_ids = COALESCE((
  SELECT json_group_array(id) FROM message_executions
  WHERE message_executions.plan_step_id = plan_steps.id
    AND message_executions.status = 'replied'
    AND message_executions.reply_message_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM json_each(plan_steps.reply_message_ids)
      WHERE json_each.value = message_executions.reply_message_id
    )
), '[]')
WHERE plan_steps.reply_message_ids <> '[]';
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN accounting_baseline_tokens INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE plan_runs SET accounting_baseline_tokens = actual_tokens - COALESCE((
  SELECT SUM(COALESCE(actual_total_tokens, CASE WHEN status = 'replied' THEN reserved_tokens ELSE 0 END))
  FROM message_executions
  WHERE message_executions.plan_id = plan_runs.id
    AND message_executions.status IN ('replied', 'failed', 'cancelled', 'superseded')
), 0);
