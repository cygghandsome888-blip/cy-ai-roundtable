ALTER TABLE sessions ADD COLUMN summary_requested_at integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS approvals_status_idx ON approvals (status, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS approvals_member_idx ON approvals (member_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks (status, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_assignee_idx ON tasks (assignee_member_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS hub_dispatches_status_idx ON hub_dispatches (status, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS hub_dispatches_session_idx ON hub_dispatches (session_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS hub_dispatches_message_idx ON hub_dispatches (user_message_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS hub_dispatches_channel_idx ON hub_dispatches (hub_channel_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS hub_dispatches_member_idx ON hub_dispatches (member_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS direct_dispatches_session_idx ON direct_dispatches (session_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS direct_dispatches_member_idx ON direct_dispatches (member_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS attachments_session_idx ON attachments (session_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS attachments_blob_key_idx ON attachments (blob_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chain_runs_session_status_idx ON chain_runs (session_id, status, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chain_runs_status_idx ON chain_runs (status, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chain_steps_chain_idx ON chain_steps (chain_id, step_index, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chain_steps_member_status_idx ON chain_steps (member_id, status);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chain_steps_user_message_idx ON chain_steps (user_message_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS context_dispatch_snapshots_session_idx ON context_dispatch_snapshots (session_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_member_idx ON messages (member_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS messages_reply_to_idx ON messages (reply_to_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS discussion_runs_status_idx ON discussion_runs (status, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS discussion_runs_host_idx ON discussion_runs (host_member_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS discussion_turns_member_idx ON discussion_turns (member_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS image_generation_claims_member_idx ON image_generation_claims (member_id, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS image_generation_claims_result_blob_idx ON image_generation_claims (result_blob_key);
--> statement-breakpoint
DROP INDEX IF EXISTS summary_versions_session_idx;
