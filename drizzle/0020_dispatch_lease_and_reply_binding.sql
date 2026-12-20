ALTER TABLE direct_dispatches ADD COLUMN lease_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN hub_reply_message_id INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX hub_dispatches_reply_unique ON hub_dispatches (hub_channel_id, hub_reply_message_id) WHERE hub_reply_message_id IS NOT NULL;
--> statement-breakpoint
DELETE FROM summary_versions WHERE id NOT IN (SELECT MIN(id) FROM summary_versions GROUP BY session_id, version);
--> statement-breakpoint
CREATE UNIQUE INDEX summary_versions_session_version_unique ON summary_versions (session_id, version);
--> statement-breakpoint
UPDATE members SET account_name = NULL WHERE account_name IS NOT NULL AND is_builtin = 0 AND id NOT IN (SELECT MIN(id) FROM members WHERE account_name IS NOT NULL GROUP BY account_name);
--> statement-breakpoint
CREATE UNIQUE INDEX members_account_name_unique ON members (account_name) WHERE account_name IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX hub_dispatches_active_unique ON hub_dispatches (user_message_id, member_id) WHERE status IN ('pending', 'processing');
