-- 同一会话同一成员的相同失败说明只留最新一条：表态指令与
-- 「你觉得呢？」两次 MuseDirectError 各落一条，表态原消息
-- 不显示，两条挨在一起像重复。各自问题的状态行仍标明结果。
DELETE FROM messages
WHERE sender_type = 'system'
  AND content LIKE '% 回复失败（已送达 Hub，生成失败%'
  AND id IN (
    SELECT m.id
    FROM messages m
    JOIN messages k
      ON k.session_id IS m.session_id
     AND k.member_id IS m.member_id
     AND k.content = m.content
     AND k.id > m.id
    WHERE m.sender_type = 'system'
  );
