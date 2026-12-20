-- 绑定机制之前的历史 done 派发没有 hub_reply_message_id，回复
-- 当年已由总管中转入库；跟随补扫它们只会把旧回复重复发一遍，
-- 直接关门。已绑首条回复的派发才跟随补入同轮后续消息。
UPDATE hub_dispatches
SET follow_up_closed_at = updated_at
WHERE status = 'done' AND hub_reply_message_id IS NULL;
