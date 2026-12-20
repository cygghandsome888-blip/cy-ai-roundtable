-- Hub 生成失败说明：旧长文案缩成一行（与代码 hubFailureNote 同形），
-- 同一问题同一成员的重复说明只留最早一条。
UPDATE messages
SET content =
  substr(content, 1, instr(content, ' 在 Hub 里这一轮回复失败了') - 1)
  || ' 回复失败（已送达 Hub，生成失败：MuseDirectError 网络/代理），点「重新发送」再试。'
WHERE sender_type = 'system'
  AND content LIKE '% 在 Hub 里这一轮回复失败了：%MuseDirectError%';
--> statement-breakpoint
UPDATE messages
SET content =
  substr(content, 1, instr(content, ' 在 Hub 里这一轮回复失败了') - 1)
  || ' 回复失败（已送达 Hub，生成失败），点「重新发送」再试。'
WHERE sender_type = 'system'
  AND content LIKE '% 在 Hub 里这一轮回复失败了：%';
--> statement-breakpoint
DELETE FROM messages
WHERE sender_type = 'system'
  AND content LIKE '% 回复失败（已送达 Hub，生成失败%'
  AND id IN (
    SELECT m.id
    FROM messages m
    JOIN messages k
      ON k.session_id IS m.session_id
     AND k.reply_to_id IS m.reply_to_id
     AND k.member_id IS m.member_id
     AND k.content = m.content
     AND k.id < m.id
    WHERE m.sender_type = 'system'
  );
