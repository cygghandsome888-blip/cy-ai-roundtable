ALTER TABLE messages ADD COLUMN discussion_id INTEGER;
--> statement-breakpoint
CREATE INDEX messages_discussion_idx ON messages (discussion_id, id);
--> statement-breakpoint
ALTER TABLE attachments ADD COLUMN plan_id INTEGER;
--> statement-breakpoint
ALTER TABLE attachments ADD COLUMN plan_step_id INTEGER;
--> statement-breakpoint
CREATE INDEX attachments_plan_idx ON attachments (plan_id, plan_step_id, id);
--> statement-breakpoint
ALTER TABLE message_executions ADD COLUMN usage_estimated INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN actual_estimated INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE plan_runs ADD COLUMN checkpoint_error TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE plan_steps
SET reply_message_ids = CASE
  WHEN reply_message_ids IS NULL OR reply_message_ids = '' OR reply_message_ids = '[]'
    THEN json_array(reply_message_id)
  WHEN NOT EXISTS (SELECT 1 FROM json_each(plan_steps.reply_message_ids) WHERE value = plan_steps.reply_message_id)
    THEN json_insert(plan_steps.reply_message_ids, '$[#]', reply_message_id)
  ELSE reply_message_ids
END
WHERE reply_message_id IS NOT NULL;
--> statement-breakpoint
UPDATE plan_steps
SET status = 'cancelled', step_index = -id,
    error = COALESCE(error, '升级对账：同序号重复步骤已取消保留，避免重复执行')
WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY plan_id, step_index
      ORDER BY CASE status
        WHEN 'done' THEN 0 WHEN 'running' THEN 1 WHEN 'failed' THEN 2
        WHEN 'pending' THEN 3 WHEN 'draft' THEN 4 WHEN 'skipped' THEN 5 ELSE 6 END,
        id DESC
    ) AS rn
    FROM plan_steps WHERE step_index > 0
  ) WHERE rn > 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX plan_steps_plan_step_unique ON plan_steps (plan_id, step_index) WHERE step_index > 0;
--> statement-breakpoint
UPDATE attachments
SET plan_step_id = (
      SELECT MIN(ps.id) FROM plan_steps ps, json_each(ps.attachment_ids) je
      WHERE je.value = attachments.id
    ),
    plan_id = (
      SELECT ps.plan_id FROM plan_steps ps, json_each(ps.attachment_ids) je
      WHERE je.value = attachments.id ORDER BY ps.id LIMIT 1
    )
WHERE EXISTS (
  SELECT 1 FROM plan_steps ps, json_each(ps.attachment_ids) je WHERE je.value = attachments.id
);
--> statement-breakpoint
UPDATE attachments
SET plan_id = (
  SELECT pr.id FROM plan_runs pr, json_each(pr.attachment_ids) je
  WHERE je.value = attachments.id ORDER BY pr.id LIMIT 1
)
WHERE plan_id IS NULL AND EXISTS (
  SELECT 1 FROM plan_runs pr, json_each(pr.attachment_ids) je WHERE je.value = attachments.id
);
--> statement-breakpoint
UPDATE messages SET discussion_id = (
  SELECT dr.id FROM discussion_runs dr WHERE dr.topic_message_id = messages.id LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM discussion_runs dr WHERE dr.topic_message_id = messages.id);
--> statement-breakpoint
UPDATE discussion_turns SET budget_settled = 1
WHERE budget_settled = 0 AND status IN ('done', 'failed', 'cancelled', 'skipped');
--> statement-breakpoint
UPDATE discussion_runs
SET reserved_tokens = COALESCE((
  SELECT SUM(dt.reserved_tokens) FROM discussion_turns dt
  WHERE dt.discussion_id = discussion_runs.id AND dt.budget_settled = 0
    AND dt.status IN ('pending', 'dispatching', 'running')
), 0);
--> statement-breakpoint
UPDATE discussion_runs SET budget_status = 'ok'
WHERE status = 'running' AND budget_status = 'paused'
  AND tokens_used + reserved_tokens < token_budget;
--> statement-breakpoint
UPDATE message_executions SET usage_estimated = 1
WHERE status = 'replied' AND actual_total_tokens IS NULL;
--> statement-breakpoint
UPDATE plan_runs SET actual_estimated = 1
WHERE EXISTS (
  SELECT 1 FROM message_executions e
  WHERE e.plan_id = plan_runs.id AND e.status = 'replied' AND e.actual_total_tokens IS NULL
);
--> statement-breakpoint
UPDATE plan_steps SET lease_expires_at = updated_at
WHERE status = 'running' AND user_message_id IS NULL AND lease_expires_at IS NULL;
