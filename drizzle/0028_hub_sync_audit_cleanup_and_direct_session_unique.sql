-- 2026-12-19 Hub 全链路对账清理（守卫式，只动实证的坏行）：
-- 1) 早期回复双份：总管中转入库一份（无 source_key），Hub 同步
--    又导入一份（hub:*）。保留原件，把 source_key 迁到原件上
--    （后续同步靠它去重），指针改指原件，删重复份及其附件。
CREATE TEMP TABLE dup_pairs AS
SELECT h.id AS hub_id, o.id AS orig_id, h.source_key AS sk
FROM messages h
JOIN messages o
  ON o.session_id = h.session_id
 AND o.member_id = h.member_id
 AND o.reply_to_id = h.reply_to_id
 AND o.content = h.content
 AND o.source_key IS NULL
 AND o.id < h.id
WHERE h.source_key LIKE 'hub:%' AND h.sender_type = 'member';
--> statement-breakpoint
UPDATE chain_steps
SET reply_message_id = (SELECT orig_id FROM dup_pairs WHERE hub_id = chain_steps.reply_message_id)
WHERE reply_message_id IN (SELECT hub_id FROM dup_pairs);
--> statement-breakpoint
UPDATE discussion_turns
SET reply_message_id = (SELECT orig_id FROM dup_pairs WHERE hub_id = discussion_turns.reply_message_id)
WHERE reply_message_id IN (SELECT hub_id FROM dup_pairs);
--> statement-breakpoint
UPDATE messages
SET quote_message_id = (SELECT orig_id FROM dup_pairs WHERE hub_id = messages.quote_message_id)
WHERE quote_message_id IN (SELECT hub_id FROM dup_pairs);
--> statement-breakpoint
UPDATE attachments
SET message_id = (SELECT orig_id FROM dup_pairs WHERE hub_id = attachments.message_id)
WHERE message_id IN (SELECT hub_id FROM dup_pairs)
  AND NOT EXISTS (
    SELECT 1 FROM attachments a2
    WHERE a2.message_id = (SELECT orig_id FROM dup_pairs WHERE hub_id = attachments.message_id)
      AND a2.filename = attachments.filename
  );
--> statement-breakpoint
DELETE FROM attachments WHERE message_id IN (SELECT hub_id FROM dup_pairs);
--> statement-breakpoint
UPDATE messages SET source_key = NULL WHERE id IN (SELECT hub_id FROM dup_pairs);
--> statement-breakpoint
UPDATE messages
SET source_key = (SELECT sk FROM dup_pairs WHERE orig_id = messages.id)
WHERE id IN (SELECT orig_id FROM dup_pairs);
--> statement-breakpoint
DELETE FROM messages WHERE id IN (SELECT hub_id FROM dup_pairs);
--> statement-breakpoint
DROP TABLE dup_pairs;
--> statement-breakpoint
-- 2) 串话五条：派发 9 的回复当年已由中转入库、派发却一直
--    pending，次日晚间把沙箱讨论的开场/短评/总结绑进旧会话
--    （问题 38）。删这五条，派发关门（已回复守卫防再犯）。
DELETE FROM messages
WHERE source_key IN ('hub:1:43', 'hub:1:582', 'hub:1:586', 'hub:1:589', 'hub:1:591')
  AND session_id = 3 AND reply_to_id = 38;
--> statement-breakpoint
UPDATE hub_dispatches
SET hub_reply_message_id = NULL,
    hub_last_reply_message_id = NULL,
    follow_up_closed_at = updated_at,
    attachments_synced_at = updated_at
WHERE user_message_id = 38 AND hub_reply_message_id = 591;
--> statement-breakpoint
-- 3) Meta Sentinel 机器推送误入总管 1v1（过滤上线前导入）：
--    删该条；该单聊若除系统说明外再无消息，连会话一并删。
DELETE FROM messages WHERE source_key = 'hub:2:617' AND session_id = 7;
--> statement-breakpoint
DELETE FROM messages
WHERE session_id = 7 AND sender_type = 'system'
  AND NOT EXISTS (
    SELECT 1 FROM messages m2
    WHERE m2.session_id = 7 AND m2.sender_type <> 'system'
  );
--> statement-breakpoint
DELETE FROM sessions
WHERE id = 7 AND direct_member_id = 1
  AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = 7);
--> statement-breakpoint
-- 4) 单聊会话唯一：先把同成员的重复 1v1 合并到最早一条
--    （消息/派发/附件等 session_id 改指保留会话），再建部分
--    唯一索引，防并发入站建出两个单聊分流往来。
CREATE TEMP TABLE dup_sessions AS
SELECT s.id AS dup_id,
       (SELECT MIN(s2.id) FROM sessions s2 WHERE s2.direct_member_id = s.direct_member_id) AS keep_id
FROM sessions s
WHERE s.direct_member_id IS NOT NULL
  AND s.id > (SELECT MIN(s2.id) FROM sessions s2 WHERE s2.direct_member_id = s.direct_member_id);
--> statement-breakpoint
UPDATE messages SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = messages.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
UPDATE hub_dispatches SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = hub_dispatches.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
UPDATE direct_dispatches SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = direct_dispatches.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
UPDATE attachments SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = attachments.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
CREATE TEMP TABLE summary_merge_map AS
SELECT sv.id AS summary_id, ds.keep_id AS keep_id,
       (SELECT COALESCE(MAX(existing.version), 0) FROM summary_versions existing WHERE existing.session_id = ds.keep_id)
       + ROW_NUMBER() OVER (PARTITION BY ds.keep_id ORDER BY sv.session_id, sv.version, sv.id) AS new_version
FROM summary_versions sv JOIN dup_sessions ds ON ds.dup_id = sv.session_id;
--> statement-breakpoint
UPDATE summary_versions
SET session_id = (SELECT keep_id FROM summary_merge_map WHERE summary_id = summary_versions.id),
    version = (SELECT new_version FROM summary_merge_map WHERE summary_id = summary_versions.id)
WHERE id IN (SELECT summary_id FROM summary_merge_map);
--> statement-breakpoint
DROP TABLE summary_merge_map;
--> statement-breakpoint
UPDATE queued_sends SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = queued_sends.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
UPDATE chain_runs SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = chain_runs.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
UPDATE discussion_runs SET session_id = (SELECT keep_id FROM dup_sessions WHERE dup_id = discussion_runs.session_id) WHERE session_id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
DELETE FROM sessions WHERE id IN (SELECT dup_id FROM dup_sessions);
--> statement-breakpoint
DROP TABLE dup_sessions;
--> statement-breakpoint
CREATE UNIQUE INDEX sessions_direct_member_unique
ON sessions (direct_member_id)
WHERE direct_member_id IS NOT NULL;
