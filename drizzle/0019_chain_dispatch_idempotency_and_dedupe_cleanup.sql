ALTER TABLE messages ADD COLUMN source_key TEXT;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN chain_step_id INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN chain_attempt INTEGER;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN chain_step_id INTEGER;
--> statement-breakpoint
ALTER TABLE hub_dispatches ADD COLUMN chain_attempt INTEGER;
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN chain_step_id INTEGER;
--> statement-breakpoint
ALTER TABLE direct_dispatches ADD COLUMN chain_attempt INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_source_key_unique ON messages (source_key) WHERE source_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX hub_dispatches_chain_attempt_unique ON hub_dispatches (chain_step_id, chain_attempt, member_id) WHERE chain_step_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX direct_dispatches_chain_attempt_unique ON direct_dispatches (chain_step_id, chain_attempt, member_id) WHERE chain_step_id IS NOT NULL;
--> statement-breakpoint
UPDATE messages SET chain_step_id = 2, chain_attempt = 7, source_key = 'chain-step:2:attempt:7' WHERE id = 113 AND session_id = 4 AND EXISTS (SELECT 1 FROM chain_steps WHERE id = 2 AND chain_id = 1 AND user_message_id = 113 AND reply_message_id = 130);
--> statement-breakpoint
UPDATE hub_dispatches SET chain_step_id = 2, chain_attempt = 7 WHERE user_message_id = 113 AND EXISTS (SELECT 1 FROM chain_steps WHERE id = 2 AND chain_id = 1 AND user_message_id = 113 AND reply_message_id = 130);
--> statement-breakpoint
DELETE FROM attachments WHERE session_id = 4 AND message_id IN (121, 122, 123, 124, 125, 126, 127, 128, 129, 132) AND EXISTS (SELECT 1 FROM chain_steps WHERE id = 2 AND chain_id = 1 AND user_message_id = 113 AND reply_message_id = 130);
--> statement-breakpoint
DELETE FROM hub_dispatches WHERE session_id = 4 AND user_message_id IN (107, 108, 109, 110, 111, 112) AND EXISTS (SELECT 1 FROM chain_steps WHERE id = 2 AND chain_id = 1 AND user_message_id = 113 AND reply_message_id = 130);
--> statement-breakpoint
DELETE FROM messages WHERE session_id = 4 AND id IN (107, 108, 109, 110, 111, 112, 114, 115, 116, 117, 118, 119, 121, 122, 123, 124, 125, 126, 127, 128, 129, 132) AND EXISTS (SELECT 1 FROM chain_steps WHERE id = 2 AND chain_id = 1 AND user_message_id = 113 AND reply_message_id = 130);
