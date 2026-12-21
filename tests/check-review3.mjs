// 第三轮审查三阶段专项断言：零付费、不真实派发。内存 SQLite
// 跑全部迁移，Actions handler 直调，宿主全 mock。
// 运行：bun tests/check-review3.mjs
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};
const assertRejects = async (fn, pattern, msg) => {
  try { await fn(); } catch (error) {
    assert(pattern.test(error instanceof Error ? error.message : String(error)), `${msg}（实际：${error?.message}）`);
    return;
  }
  throw new Error(`断言失败：${msg}（没有抛错）`);
};
const migrationFiles = readdirSync(new URL("../drizzle", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
const applyMigrations = (sqlite, files) => {
  for (const file of files) {
    const sqlText = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
    for (const stmt of sqlText.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
  }
};
const sqlite = new Database(":memory:");
applyMigrations(sqlite, migrationFiles);
const rawDb = drizzle(sqlite);
const db = new Proxy(rawDb, {
  get(target, prop) {
    if (prop === "batch") return async (stmts) => { let r; for (const st of stmts) r = await st; return r; };
    const v = target[prop];
    return typeof v === "function" ? v.bind(target) : v;
  },
});
const rows = (q, ...p) => sqlite.query(q).all(...p);
const row = (q, ...p) => sqlite.query(q).get(...p);
const now = Date.now();
const ctx = {
  db: () => db,
  invalidateQueries: () => undefined,
  agent: { spawnTask: async () => ({ ok: true }) },
  blobs: {
    getUrl: async (key) => `./blobs/${key}`,
    put: async () => undefined,
    delete: async () => undefined,
    head: async () => null,
  },
  executePrivileged: async () => { throw new Error("mock 不应调用特权通道"); },
  spaceDir: "/tmp",
};
await Actions.createApproval.handler(ctx, { title: "种子", detail: "", memberId: null });
const hostId = row("SELECT id FROM members WHERE is_host=1").id;
const otherId = row("SELECT id FROM members WHERE kind='ai' AND is_host=0 AND enabled=1 ORDER BY id LIMIT 1").id;
const thirdId = row("SELECT id FROM members WHERE kind='ai' AND is_host=0 AND enabled=1 AND id<>? ORDER BY id LIMIT 1", otherId).id;
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('审查三', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='审查三'").id;
const waitFor = async (fn, msg) => {
  for (let i = 0; i < 150; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`等待超时：${msg}`);
};
const stepDraft = (over = {}) => ({
  id: null, title: "步", instruction: "做事", memberIds: [hostId], toolsEnabled: false,
  expectedOutput: "结论", modelSelections: {}, skillId: null, skillAuto: true,
  contextScope: "question", attachmentIds: [], quotes: [], ...over,
});

// ---- 阶段一：两端同时编辑/确认，版本校验 ----
const { plan: planA } = await Actions.createPlan.handler(ctx, {
  sessionId, content: "版本测试任务", targetMemberIds: [hostId], budgetTokens: null, title: "",
  attachmentIds: [], quotes: [], chainMode: "auto", skillId: null, skillAuto: true,
});
const stepA = planA.steps[0];
const { plan: planA2 } = await Actions.updatePlan.handler(ctx, {
  planId: planA.id, expectedConfigVersion: 1, title: "甲端改的",
  steps: [stepDraft({ id: stepA.id, title: "步", instruction: "甲端指令" })],
});
assert(planA2.configVersion === 2 && planA2.steps[0].id === stepA.id, "保存带版本校验并按稳定步骤 ID 原地更新");
await assertRejects(
  () => Actions.updatePlan.handler(ctx, {
    planId: planA.id, expectedConfigVersion: 1, title: "乙端旧版",
    steps: [stepDraft({ id: stepA.id, instruction: "乙端指令" })],
  }),
  /配置已变化.*v1.*v2/,
  "另一端旧版本保存被拒绝并说明差异",
);
assert(row("SELECT instruction FROM plan_steps WHERE id=?", stepA.id).instruction === "甲端指令", "旧版本保存没有改动步骤（原子拒绝）");
await assertRejects(
  () => Actions.controlPlan.handler(ctx, { planId: planA.id, action: "confirm", expectedConfigVersion: 1 }),
  /旧卡不能批准新配置/,
  "旧确认卡不能批准新配置",
);
assert(row("SELECT status FROM plan_runs WHERE id=?", planA.id).status === "awaiting_confirmation", "旧卡确认没有派发");

// ---- 阶段一：暂停时步骤在途，编辑锁定 ----
const { plan: planB } = await Actions.createPlan.handler(ctx, {
  sessionId, content: "在途锁定任务", targetMemberIds: [hostId], budgetTokens: null, title: "",
  attachmentIds: [], quotes: [], chainMode: "auto", skillId: null, skillAuto: true,
});
const { plan: planB2 } = await Actions.updatePlan.handler(ctx, {
  planId: planB.id, expectedConfigVersion: 1,
  steps: [
    stepDraft({ id: planB.steps[0].id, title: "第一步", instruction: "在途指令一" }),
    stepDraft({ title: "第二步", instruction: "后续指令二" }),
  ],
});
await Actions.controlPlan.handler(ctx, { planId: planB.id, action: "confirm", expectedConfigVersion: planB2.configVersion });
await waitFor(() => row("SELECT user_message_id FROM plan_steps WHERE plan_id=? AND step_index=1", planB.id)?.user_message_id, "第一步派发");
const runningStep = row("SELECT * FROM plan_steps WHERE plan_id=? AND step_index=1", planB.id);
const secondStep = row("SELECT * FROM plan_steps WHERE plan_id=? AND step_index=2", planB.id);
await Actions.controlPlan.handler(ctx, { planId: planB.id, action: "pause" });
const { plan: planB3 } = await Actions.updatePlan.handler(ctx, {
  planId: planB.id, expectedConfigVersion: planB2.configVersion,
  steps: [
    stepDraft({ id: runningStep.id, title: "第一步", instruction: "在途指令一" }),
    stepDraft({ id: secondStep.id, title: "第二步", instruction: "改过的后续指令二" }),
  ],
});
const runningAfter = row("SELECT * FROM plan_steps WHERE id=?", runningStep.id);
assert(runningAfter.status === "running" && runningAfter.user_message_id === runningStep.user_message_id, "暂停编辑保留在途步骤原样（ID/状态/消息不变）");
assert(rows("SELECT id FROM plan_steps WHERE plan_id=? AND step_index=1", planB.id).length === 1, "没有生成重复的第一步");
await assertRejects(
  () => Actions.updatePlan.handler(ctx, {
    planId: planB.id, expectedConfigVersion: planB3.configVersion,
    steps: [stepDraft({ id: secondStep.id, title: "第二步", instruction: "改过的后续指令二" })],
  }),
  /已锁定不能删除/,
  "删除在途步骤被拒绝",
);
await assertRejects(
  () => Actions.updatePlan.handler(ctx, {
    planId: planB.id, expectedConfigVersion: planB3.configVersion,
    steps: [
      stepDraft({ id: runningStep.id, title: "第一步", instruction: "偷改在途指令" }),
      stepDraft({ id: secondStep.id, title: "第二步", instruction: "改过的后续指令二" }),
    ],
  }),
  /输入已锁定/,
  "修改在途步骤指令被拒绝",
);
await Actions.controlPlan.handler(ctx, { planId: planB.id, action: "confirm", expectedConfigVersion: planB3.configVersion });
assert(rows("SELECT id FROM messages WHERE content LIKE '%在途指令一%'").length === 1, "重新确认后在途步骤没有重复派发");

// ---- 阶段一：部分成功保留产出，只补失败成员 ----
sqlite.exec(`INSERT INTO plan_runs (session_id, title, goal, status, source_content, config_version, created_at, updated_at) VALUES (${sessionId}, '部分成功计划', '', 'paused', '', 1, ${now}, ${now})`);
const partialPlanId = row("SELECT id FROM plan_runs WHERE title='部分成功计划'").id;
sqlite.exec(`INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, created_at) VALUES (${sessionId}, 'member', ${hostId}, 'Muse 总管', '已成功产出XYZ', '[]', ${now})`);
const partialReplyId = row("SELECT id FROM messages WHERE content='已成功产出XYZ'").id;
sqlite.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, reply_message_ids, failed_member_ids, error, created_at, updated_at)
  VALUES (${partialPlanId}, 1, '双人步', '双人指令', '[${hostId},${otherId}]', 'failed', '[${partialReplyId}]', '[${otherId}]', '一位失败', ${now}, ${now})`);
const partialStepId = row("SELECT id FROM plan_steps WHERE plan_id=?", partialPlanId).id;
const { plan: partialEdited } = await Actions.updatePlan.handler(ctx, {
  planId: partialPlanId, expectedConfigVersion: 1,
  steps: [stepDraft({ id: partialStepId, title: "双人步", instruction: "双人指令改", memberIds: [hostId, otherId], outputMode: "reuse" })],
});
const partialAfter = row("SELECT * FROM plan_steps WHERE id=?", partialStepId);
assert(JSON.parse(partialAfter.reply_message_ids).includes(partialReplyId), "编辑后部分成功产出保留");
assert(JSON.parse(partialAfter.failed_member_ids).join() === String(otherId), "只补失败成员，成功成员不重跑");
assert(partialEdited.status === "awaiting_confirmation", "部分成功编辑回待重新确认");

// ---- 阶段一：附件预算暂停后重试携带同一组原始文件 ----
sqlite.exec(`INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, created_at) VALUES (NULL, ${sessionId}, 'blob-retry-1', '原始材料.pdf', 'application/pdf', 100, 'file', 'upload', ${now})`);
const retryAttId = row("SELECT id FROM attachments WHERE blob_key='blob-retry-1'").id;
const { plan: planC } = await Actions.createPlan.handler(ctx, {
  sessionId, content: "分析原始材料", targetMemberIds: [hostId], budgetTokens: 1, title: "",
  attachmentIds: [retryAttId], quotes: [], chainMode: "auto", skillId: null, skillAuto: true,
});
assert(row("SELECT plan_id FROM attachments WHERE id=?", retryAttId).plan_id === planC.id, "附件材料有独立计划引用");
await Actions.controlPlan.handler(ctx, { planId: planC.id, action: "confirm", expectedConfigVersion: 1 });
await waitFor(() => row("SELECT status FROM plan_runs WHERE id=?", planC.id).status === "paused", "预算暂停");
const firstAttemptMsg = row("SELECT user_message_id FROM plan_steps WHERE plan_id=?", planC.id).user_message_id;
assert(firstAttemptMsg && row("SELECT message_id FROM attachments WHERE id=?", retryAttId).message_id === firstAttemptMsg, "首次尝试附件绑到派发消息");
await Actions.controlPlan.handler(ctx, { planId: planC.id, action: "addBudget", addTokens: 500000, expectedConfigVersion: planC.configVersion });
await Actions.controlPlan.handler(ctx, { planId: planC.id, action: "resume" });
await waitFor(() => {
  const m = row("SELECT user_message_id FROM plan_steps WHERE plan_id=?", planC.id).user_message_id;
  return m && m !== firstAttemptMsg;
}, "追加预算后重试派发");
const retryMsg = row("SELECT user_message_id FROM plan_steps WHERE plan_id=?", planC.id).user_message_id;
const retryAtts = rows("SELECT * FROM attachments WHERE message_id=?", retryMsg);
assert(retryAtts.some((a) => a.blob_key === "blob-retry-1" && a.filename === "原始材料.pdf"), "预算暂停重试携带同一组原始文件（克隆）");
assert(retryAtts.some((a) => a.plan_id === planC.id), "重试附件带计划引用");

// 维护回收排除未结束计划材料
sqlite.exec(`INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, plan_id, created_at) VALUES (NULL, ${sessionId}, 'blob-keep-1', '待确认材料.pdf', 'application/pdf', 100, 'file', 'upload', ${planA.id}, ${now - 90 * 86400000})`);
sqlite.exec(`INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, created_at) VALUES (NULL, ${sessionId}, 'blob-stale-1', '废稿.pdf', 'application/pdf', 100, 'file', 'upload', ${now - 90 * 86400000})`);
await Actions.runDbMaintenance.handler(ctx, { dryRun: false, retentionDays: 30 }).catch(() => undefined);
assert(row("SELECT id FROM attachments WHERE blob_key='blob-keep-1'"), "维护回收保留未结束计划引用的附件");
assert(!row("SELECT id FROM attachments WHERE blob_key='blob-stale-1'"), "维护回收仍清真正的超期废稿");

// 附件超上限列出省略项
const manyAttIds = [];
for (let i = 1; i <= 9; i += 1) {
  sqlite.exec(`INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, created_at) VALUES (NULL, ${sessionId}, 'blob-many-${i}', '材料${i}.pdf', 'application/pdf', 100, 'file', 'upload', ${now})`);
  manyAttIds.push(row(`SELECT id FROM attachments WHERE blob_key='blob-many-${i}'`).id);
}
const { plan: planD } = await Actions.createPlan.handler(ctx, {
  sessionId, content: "看九份材料", targetMemberIds: [hostId], budgetTokens: null, title: "",
  attachmentIds: manyAttIds, quotes: [], chainMode: "auto", skillId: null, skillAuto: true,
});
await Actions.controlPlan.handler(ctx, { planId: planD.id, action: "confirm", expectedConfigVersion: 1 });
await waitFor(() => row("SELECT user_message_id FROM plan_steps WHERE plan_id=?", planD.id)?.user_message_id, "九附件派发");
const manyMsg = row("SELECT content FROM messages WHERE id=?", row("SELECT user_message_id FROM plan_steps WHERE plan_id=?", planD.id).user_message_id);
assert(manyMsg.content.includes("材料9.pdf") && manyMsg.content.includes("未发送"), "附件超上限在派发内容列出省略项");

// ---- 阶段一：结果未知查询/确认未发出分离，认领有效期 ----
sqlite.exec(`INSERT INTO plan_runs (session_id, title, goal, status, source_content, pause_reason, config_version, created_at, updated_at) VALUES (${sessionId}, '未知计划', '', 'paused', '', 'unknown_result', 1, ${now}, ${now})`);
const unknownPlanId = row("SELECT id FROM plan_runs WHERE title='未知计划'").id;
sqlite.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, attempt, request_key, lease_expires_at, created_at, updated_at)
  VALUES (${unknownPlanId}, 1, '步', '未知指令', '[${hostId}]', 'running', 1, 'plan:${unknownPlanId}:step:1:attempt:1', ${now + 600000}, ${now}, ${now})`);
await assertRejects(
  () => Actions.controlPlan.handler(ctx, { planId: unknownPlanId, action: "resume", confirmNotSent: true }),
  /认领未过期/,
  "认领未过期时手动继续被拒绝",
);
await Actions.controlPlan.handler(ctx, { planId: unknownPlanId, action: "checkUnknown" });
assert(row("SELECT error FROM plan_steps WHERE plan_id=?", unknownPlanId).error.includes("认领未过期"), "查询状态说明认领未过期且不重发");
assert(rows("SELECT id FROM messages WHERE content LIKE '%未知指令%'").length === 0, "查询状态没有重发");
sqlite.exec(`UPDATE plan_steps SET lease_expires_at=${now - 1000} WHERE plan_id=${unknownPlanId}`);
await assertRejects(
  () => Actions.controlPlan.handler(ctx, { planId: unknownPlanId, action: "resume" }),
  /确认未发出/,
  "过期后未确认未发出不能直接重试",
);
await Actions.controlPlan.handler(ctx, { planId: unknownPlanId, action: "checkUnknown" });
await Actions.controlPlan.handler(ctx, { planId: unknownPlanId, action: "resume", confirmNotSent: true });
await waitFor(() => rows("SELECT id FROM messages WHERE content LIKE '%未知指令%'").length === 1, "确认未发出后重发一次");
assert(rows("SELECT id FROM messages WHERE content LIKE '%未知指令%'").length === 1, "确认未发出后只重发一次");

// ---- 阶段二：统一预算（旧回复用量不消失、未知用量标估算） ----
sqlite.exec(`INSERT INTO sessions (title, cost_budget_tokens, created_at, updated_at) VALUES ('预算会话', 5000, ${now}, ${now})`);
const budgetSessionId = row("SELECT id FROM sessions WHERE title='预算会话'").id;
sqlite.exec(`INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, host_status, created_at) VALUES (${budgetSessionId}, 'user', 'Wang', '预算问题', '[${hostId}]', 'replied', ${now})`);
const budgetQuestionId = row("SELECT id FROM messages WHERE content='预算问题'").id;
sqlite.exec(`INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, reply_to_id, created_at) VALUES (${budgetSessionId}, 'member', ${hostId}, 'Muse 总管', '旧回复', '[]', ${budgetQuestionId}, ${now})`);
const budgetReplyId = row("SELECT id FROM messages WHERE content='旧回复'").id;
sqlite.exec(`INSERT INTO message_executions (user_message_id, session_id, member_id, revision, attempt, route, status, source_key, reserved_tokens, reply_message_id, created_at, updated_at)
  VALUES (${budgetQuestionId}, ${budgetSessionId}, ${hostId}, 1, 1, 'relay', 'replied', 'exec:budget:1', 6000, ${budgetReplyId}, ${now}, ${now})`);
const regen = await Actions.regenerateReply.handler(ctx, { messageId: budgetReplyId });
assert(regen.hostStatus === "failed", "预算耗尽时重新生成被统一预算拦截");
assert(row("SELECT superseded_at FROM messages WHERE id=?", budgetReplyId).superseded_at === null, "预算拦截后旧回复恢复显示");
assert(rows("SELECT id FROM messages WHERE session_id=? AND content LIKE '%预算拦截%'", budgetSessionId).length >= 1, "预算拦截有系统说明");
const state = await Actions.getState.handler(ctx, { sessionId: budgetSessionId, beforeMessageId: null });
assert(state.cost.usedTokens >= 6000 && state.cost.usedEstimated === true, "无 usage 按预留估算计入已用并标估算");

// ---- 阶段二：连续两场讨论隔离（插话绑定、旧插话不加入） ----
sqlite.exec(`INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, round_kind, created_at) VALUES (${sessionId}, 'user', 'Wang', '插话：旧插话秘密OLD', '[]', 'discussion-steer', ${now})`);
const { discussionId: disc1 } = await Actions.startDiscussion.handler(ctx, {
  sessionId, topic: "第一场话题", memberIds: [otherId, thirdId], rounds: 1, tokenBudget: 500000, maxMinutes: 20,
  contextScope: "topic", materialMessageIds: [],
});
await Actions.controlDiscussion.handler(ctx, { discussionId: disc1, action: "steer", text: "第一场插话秘密FIRST", addTokens: 1000 });
assert(row("SELECT discussion_id FROM messages WHERE content LIKE '%第一场插话秘密%'").discussion_id === disc1, "插话绑定本场讨论 ID");
await Actions.controlDiscussion.handler(ctx, { discussionId: disc1, action: "stop", text: "", addTokens: 1000 });
const { discussionId: disc2 } = await Actions.startDiscussion.handler(ctx, {
  sessionId, topic: "第二场话题", memberIds: [otherId, thirdId], rounds: 1, tokenBudget: 500000, maxMinutes: 20,
  contextScope: "topic", materialMessageIds: [],
});
await waitFor(() => row("SELECT user_message_id FROM discussion_turns WHERE discussion_id=? AND kind='opening'", disc2)?.user_message_id, "第二场开场派发");
const openingMsg = row("SELECT context_snapshot FROM messages WHERE id=?", row("SELECT user_message_id FROM discussion_turns WHERE discussion_id=? AND kind='opening'", disc2).user_message_id);
assert(!String(openingMsg.context_snapshot).includes("第一场插话秘密"), "上一场插话不进下一场讨论");
assert(!String(openingMsg.context_snapshot).includes("旧插话秘密"), "未绑定旧插话默认不加入讨论");
await Actions.controlDiscussion.handler(ctx, { discussionId: disc2, action: "stop", text: "", addTokens: 1000 }).catch(() => undefined);

// 讨论总结预留：预算只够非总结回合时先暂停，不吃光总结额度
sqlite.exec(`INSERT INTO discussion_runs (session_id, topic, status, phase, current_round, total_rounds, member_ids, token_budget, tokens_used, reserved_tokens, budget_status, context_scope, created_at, updated_at)
  VALUES (${sessionId}, '预留话题', 'running', 'round', 1, 1, '[${hostId},${otherId}]', 25000, 0, 0, 'ok', 'topic', ${now}, ${now})`);
const reserveDiscId = row("SELECT id FROM discussion_runs WHERE topic='预留话题'").id;
sqlite.exec(`INSERT INTO discussion_turns (discussion_id, kind, round, member_id, status, created_at, updated_at) VALUES (${reserveDiscId}, 'speech', 1, ${hostId}, 'pending', ${now}, ${now})`);
await Actions.controlDiscussion.handler(ctx, { discussionId: reserveDiscId, action: "addBudget", text: "", addTokens: 1000 });
const reserveTurn = row("SELECT * FROM discussion_turns WHERE discussion_id=?", reserveDiscId);
assert(reserveTurn.status === "pending" && String(reserveTurn.error).includes("总结预留"), "非总结回合预留总结额度，余额不足先暂停");
assert(row("SELECT budget_status FROM discussion_runs WHERE id=?", reserveDiscId).budget_status === "paused", "预留失败讨论落 paused");

// ---- 阶段三：草稿冲突正文+收件成员 ----
const draft1 = await Actions.saveDraft.handler(ctx, { sessionId, draftText: "同一正文", targetMemberIds: [hostId], draftRevision: 0 });
assert(draft1.accepted, "草稿首次保存");
const draft2 = await Actions.saveDraft.handler(ctx, { sessionId, draftText: "同一正文", targetMemberIds: [otherId], draftRevision: 0 });
assert(!draft2.accepted && draft2.serverTargetIds.join() === String(hostId), "正文相同但收件成员不同也判冲突并返回服务端成员");

// ---- 阶段三：检查点失败补建 ----
sqlite.exec(`INSERT INTO plan_runs (session_id, title, goal, status, source_content, checkpoint_error, config_version, created_at, updated_at) VALUES (${sessionId}, '补建计划', '', 'done', '', '模拟创建失败', 1, ${now}, ${now})`);
const rebuildPlanId = row("SELECT id FROM plan_runs WHERE title='补建计划'").id;
sqlite.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, reply_message_ids, created_at, updated_at)
  VALUES (${rebuildPlanId}, 1, '步', '指令', '[${hostId}]', 'done', '[${partialReplyId}]', ${now}, ${now})`);
const { checkpoint } = await Actions.createCheckpoint.handler(ctx, {
  sessionId, title: "计划完成：补建计划", note: "补建", messageId: null, evidenceMessageIds: [], planId: rebuildPlanId,
});
assert(checkpoint.planId === rebuildPlanId && checkpoint.evidenceMessageIds.includes(partialReplyId), "补建检查点证据取步骤产出");
assert(row("SELECT checkpoint_error FROM plan_runs WHERE id=?", rebuildPlanId).checkpoint_error === "", "补建后清除 checkpointError");
await assertRejects(
  () => Actions.createCheckpoint.handler(ctx, { sessionId, title: "再补", note: "", messageId: null, evidenceMessageIds: [], planId: rebuildPlanId }),
  /已有检查点/,
  "重复补建被拒绝",
);

// ---- 阶段二：0040 补偿迁移旧库升级 ----
const old = new Database(":memory:");
applyMigrations(old, migrationFiles.filter((f) => f < "0040"));
const oldRow = (q, ...p) => old.query(q).get(...p);
old.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('旧会话', ${now}, ${now})`);
const oldSessionId = oldRow("SELECT id FROM sessions").id;
old.exec(`INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, created_at) VALUES (${oldSessionId}, 'user', 'Wang', '旧话题', '[]', ${now})`);
const oldTopicId = oldRow("SELECT id FROM messages WHERE content='旧话题'").id;
old.exec(`INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, created_at) VALUES (${oldSessionId}, 'member', 1, '成员', '旧成果', '[]', ${now})`);
const oldReplyId = oldRow("SELECT id FROM messages WHERE content='旧成果'").id;
old.exec(`INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, created_at) VALUES (NULL, ${oldSessionId}, 'old-att', '旧材料.pdf', 'application/pdf', 10, 'file', 'upload', ${now})`);
const oldAttId = oldRow("SELECT id FROM attachments").id;
old.exec(`INSERT INTO plan_runs (session_id, title, goal, status, source_content, attachment_ids, created_at, updated_at) VALUES (${oldSessionId}, '旧计划', '', 'paused', '', '[${oldAttId}]', ${now}, ${now})`);
const oldPlanId = oldRow("SELECT id FROM plan_runs").id;
old.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, reply_message_id, reply_message_ids, attachment_ids, created_at, updated_at)
  VALUES (${oldPlanId}, 1, '步一', '指令', '[1]', 'done', ${oldReplyId}, '[]', '[${oldAttId}]', ${now}, ${now})`);
old.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, created_at, updated_at)
  VALUES (${oldPlanId}, 1, '重复步', '指令', '[1]', 'pending', ${now}, ${now})`);
old.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, created_at, updated_at)
  VALUES (${oldPlanId}, 2, '中断步', '指令', '[1]', 'running', ${now}, ${now})`);
old.exec(`INSERT INTO discussion_runs (session_id, topic, status, phase, member_ids, token_budget, tokens_used, reserved_tokens, budget_status, topic_message_id, created_at, updated_at)
  VALUES (${oldSessionId}, '旧讨论', 'running', 'round', '[1,2]', 100000, 1000, 99999, 'paused', ${oldTopicId}, ${now}, ${now})`);
const oldDiscId = oldRow("SELECT id FROM discussion_runs").id;
old.exec(`INSERT INTO discussion_turns (discussion_id, kind, round, member_id, status, reserved_tokens, budget_settled, created_at, updated_at)
  VALUES (${oldDiscId}, 'round', 1, 1, 'done', 5000, 0, ${now}, ${now})`);
old.exec(`INSERT INTO discussion_turns (discussion_id, kind, round, member_id, status, reserved_tokens, budget_settled, created_at, updated_at)
  VALUES (${oldDiscId}, 'round', 1, 2, 'pending', 3000, 0, ${now}, ${now})`);
old.exec(`INSERT INTO message_executions (user_message_id, session_id, member_id, revision, attempt, route, status, source_key, reserved_tokens, plan_id, reply_message_id, created_at, updated_at)
  VALUES (${oldTopicId}, ${oldSessionId}, 1, 1, 1, 'relay', 'replied', 'exec:old:1', 7000, ${oldPlanId}, ${oldReplyId}, ${now}, ${now})`);
applyMigrations(old, migrationFiles.filter((f) => f >= "0040"));
assert(JSON.parse(oldRow("SELECT reply_message_ids FROM plan_steps WHERE plan_id=? AND step_index=1", oldPlanId).reply_message_ids).includes(oldReplyId), "0040 回填 reply_message_ids");
const dupStep = oldRow("SELECT * FROM plan_steps WHERE title='重复步'");
assert(dupStep.status === "cancelled" && dupStep.step_index < 0, "0040 重复步骤序号取消并移出正序号");
assert(oldRow("SELECT name FROM sqlite_master WHERE type='index' AND name='plan_steps_plan_step_unique'"), "0040 建步骤唯一索引");
assert(oldRow("SELECT plan_id FROM attachments WHERE id=?", oldAttId).plan_id === oldPlanId, "0040 回填未完成计划附件引用");
assert(oldRow("SELECT discussion_id FROM messages WHERE id=?", oldTopicId).discussion_id === oldDiscId, "0040 回填讨论话题绑定");
assert(oldRow("SELECT reserved_tokens FROM discussion_runs WHERE id=?", oldDiscId).reserved_tokens === 3000, "0040 讨论预留对账");
assert(oldRow("SELECT budget_status FROM discussion_runs WHERE id=?", oldDiscId).budget_status === "ok", "0040 余额充足的 paused 讨论恢复 ok");
assert(oldRow("SELECT usage_estimated FROM message_executions WHERE source_key='exec:old:1'").usage_estimated === 1, "0040 未知用量标估算");
assert(oldRow("SELECT actual_estimated FROM plan_runs WHERE id=?", oldPlanId).actual_estimated === 1, "0040 计划已用标含估算");
assert(oldRow("SELECT lease_expires_at FROM plan_steps WHERE title='中断步'").lease_expires_at !== null, "0040 旧中断步补过期认领可恢复");

console.log(`\n全部 ${passed} 条断言通过`);
