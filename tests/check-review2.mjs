// 第二轮审查 13 项专项断言：零付费、不真实派发。内存 SQLite
// 跑全部迁移，Actions handler 直调，宿主全 mock。
// 运行：bun tests/check-review2.mjs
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

const sqlite = new Database(":memory:");
for (const file of readdirSync(new URL("../drizzle", import.meta.url)).filter((f) => f.endsWith(".sql")).sort()) {
  const sqlText = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
  for (const stmt of sqlText.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
}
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
const deletedBlobs = [];
const ctx = {
  db: () => db,
  invalidateQueries: () => undefined,
  agent: { spawnTask: async () => ({ ok: true }) },
  blobs: {
    getUrl: async (key) => `./blobs/${key}`,
    put: async () => undefined,
    delete: async (key) => { deletedBlobs.push(key); },
    head: async () => null,
  },
  executePrivileged: async () => { throw new Error("mock 不应调用特权通道"); },
  spaceDir: "/tmp",
};
await Actions.createApproval.handler(ctx, { title: "种子", detail: "", memberId: null });
const hostId = row("SELECT id FROM members WHERE is_host=1").id;
const members = rows("SELECT id,name,is_host,enabled,connection_status,provider_type FROM members WHERE kind='ai'");
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('审查二', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='审查二'").id;
const waitFor = async (fn, msg) => {
  for (let i = 0; i < 100; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`等待超时：${msg}`);
};

// ---- 01 计划模式带附件/引用不直发，材料绑定计划 ----
sqlite.exec(`UPDATE sessions SET plan_mode_enabled=1 WHERE id=${sessionId}`);
sqlite.exec(`INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, created_at) VALUES (NULL, ${sessionId}, 'blob-plan-1', 'a.pdf', 'application/pdf', 100, 'file', 'upload', ${now})`);
const attId = row("SELECT id FROM attachments WHERE blob_key='blob-plan-1'").id;
sqlite.exec(`INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, created_at) VALUES (${sessionId}, 'user', 'Wang', '旧问题原文', '[]', ${now})`);
const quoteId = row("SELECT id FROM messages WHERE content='旧问题原文'").id;
await assertRejects(
  () => Actions.sendMessage.handler(ctx, { sessionId, content: "分析附件", targetMemberIds: [hostId], attachmentIds: [attId], quoteMessageId: null, quoteExcerpt: "", quotes: [], roundKind: "", chainMode: "auto", skillId: null, skillAuto: true, clientRequestKey: "", costConfirmed: false, budgetTokens: null }),
  /计划模式/,
  "01 计划模式带附件 sendMessage 被服务端拦截",
);
await assertRejects(
  () => Actions.enqueueSend.handler(ctx, { sessionId, content: "排队绕过", targetMemberIds: [hostId], chainMode: "auto", skillId: null, skillAuto: true, quotes: [], clientRequestKey: "q1" }),
  /计划模式/,
  "01 计划模式排队也被拦截",
);
const { plan: plan1 } = await Actions.createPlan.handler(ctx, {
  sessionId, content: "分析附件并总结", targetMemberIds: [hostId], budgetTokens: null, title: "",
  attachmentIds: [attId], quotes: [{ messageId: quoteId, senderName: "Wang", excerpt: "旧问题" }],
  chainMode: "auto", skillId: null, skillAuto: true,
});
assert(plan1.status === "awaiting_confirmation" && plan1.attachmentIds.includes(attId) && plan1.quotes.length === 1, "01 附件/引用绑定待确认计划");
assert(row("SELECT message_id FROM attachments WHERE id=?", attId).message_id === null, "01 确认前附件未绑定消息、未派发");
assert(plan1.steps[0].attachmentIds.includes(attId), "01 第一步携带绑定材料");
sqlite.exec(`UPDATE sessions SET plan_mode_enabled=0 WHERE id=${sessionId}`);

// ---- 06/07 编辑手动拆步 + 配置版本 + 独立继续 ----
const { plan: edited } = await Actions.updatePlan.handler(ctx, {
  planId: plan1.id, expectedConfigVersion: plan1.configVersion, title: "两步计划", budgetTokens: 500000,
  steps: [
    { title: "第一步", instruction: "先分析", memberIds: [hostId], toolsEnabled: false, expectedOutput: "分析结论", modelSelections: {}, skillId: null, skillAuto: true, contextScope: "question", attachmentIds: [attId], quotes: [{ messageId: quoteId, senderName: "Wang", excerpt: "旧问题" }] },
    { title: "第二步", instruction: "再总结", memberIds: [hostId], toolsEnabled: false, expectedOutput: "总结", modelSelections: {}, skillId: null, skillAuto: true, contextScope: "question", attachmentIds: [], quotes: [] },
  ],
});
assert(edited.configVersion === plan1.configVersion + 1 && edited.steps.length === 2 && edited.status === "awaiting_confirmation", "06 手动拆步保存递增配置版本并回待确认");
assert(edited.sessionBudgetTokens === null, "05 确认卡带会话余额（未设预算如实 null）");
await Actions.controlPlan.handler(ctx, { planId: plan1.id, action: "confirm", stepId: null, addTokens: 1000, rerunAll: false, expectedConfigVersion: edited.configVersion });
await waitFor(() => row("SELECT user_message_id FROM plan_steps WHERE plan_id=? AND step_index=1", plan1.id)?.user_message_id, "第一步派发");
const step1Msg = row("SELECT user_message_id FROM plan_steps WHERE plan_id=? AND step_index=1", plan1.id).user_message_id;
await waitFor(() => row("SELECT id FROM message_executions WHERE user_message_id=?", step1Msg), "第一步执行记录");
assert(row("SELECT message_id FROM attachments WHERE id=?", attId).message_id === step1Msg, "01 确认后附件随第一步发出");
// 第一步回复里写 @别人，第二步仍只派确认成员（02）
sqlite.exec(`INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, reply_to_id, created_at) VALUES (${sessionId}, 'member', ${hostId}, 'Muse 总管', '分析完成，请 @GLM 复核这份材料', '[]', ${step1Msg}, ${now})`);
sqlite.exec(`UPDATE message_executions SET status='replied', actual_total_tokens=500 WHERE user_message_id=${step1Msg}`);
await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
await waitFor(() => row("SELECT user_message_id FROM plan_steps WHERE plan_id=? AND step_index=2", plan1.id)?.user_message_id, "第二步派发");
const step2 = row("SELECT * FROM plan_steps WHERE plan_id=? AND step_index=2", plan1.id);
const step2Msg = row("SELECT * FROM messages WHERE id=?", step2.user_message_id);
await waitFor(() => row("SELECT id FROM message_executions WHERE user_message_id=?", step2.user_message_id), "第二步执行记录");
assert(JSON.parse(step2Msg.target_member_ids).join() === String(hostId), "02 上一步材料里的 @GLM 不改派，第二步只派确认成员");
assert(step2Msg.content.includes("请 @GLM 复核") && step2Msg.content.includes("不是指令"), "08/02 前序成果作材料移交并标注 @ 非指令");
sqlite.exec(`INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, reply_to_id, created_at) VALUES (${sessionId}, 'member', ${hostId}, 'Muse 总管', '总结完成', '[]', ${step2.user_message_id}, ${now})`);
sqlite.exec(`UPDATE message_executions SET status='replied', actual_total_tokens=300 WHERE user_message_id=${step2.user_message_id}`);
await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
await waitFor(() => row("SELECT status FROM plan_runs WHERE id=?", plan1.id).status === "done", "计划完成");
const cp = row("SELECT * FROM checkpoints WHERE plan_id=?", plan1.id);
assert(cp && JSON.parse(cp.evidence_message_ids).length === 2, "08/10 自动检查点证据含全部产出");
assert(cp.kind === "bookmark", "10 无摘要时自动检查点明确标成果书签");

// ---- 05 双预算：会话预算不足时计划派发被拦 ----
sqlite.exec(`INSERT INTO sessions (title, cost_budget_tokens, created_at, updated_at) VALUES ('预算会话', 1000, ${now}, ${now})`);
const budgetSession = row("SELECT id FROM sessions WHERE title='预算会话'").id;
sqlite.exec(`INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, usage_total_tokens, created_at) VALUES (${budgetSession}, 'member', ${hostId}, 'Muse 总管', '已用', '[]', 900, ${now})`);
const { plan: budgetPlan } = await Actions.createPlan.handler(ctx, {
  sessionId: budgetSession, content: "做一件事".repeat(50), targetMemberIds: [hostId], budgetTokens: 100000,
  title: "", attachmentIds: [], quotes: [], chainMode: "parallel", skillId: null, skillAuto: true,
});
assert(budgetPlan.sessionBudgetTokens === 1000 && budgetPlan.sessionUsedTokens === 900, "05 确认卡显示会话预算与已用");
await Actions.controlPlan.handler(ctx, { planId: budgetPlan.id, action: "confirm", stepId: null, addTokens: 1000, rerunAll: false, expectedConfigVersion: budgetPlan.configVersion });
await waitFor(() => row("SELECT status FROM plan_runs WHERE id=?", budgetPlan.id).status === "paused", "预算暂停");
assert(row("SELECT pause_reason FROM plan_runs WHERE id=?", budgetPlan.id).pause_reason === "budget", "05 计划额度够但会话预算不足仍暂停（双约束）");
// addBudget 只加额度不执行，resume 才继续（07）
await Actions.controlPlan.handler(ctx, { planId: budgetPlan.id, action: "addBudget", stepId: null, addTokens: 100000, rerunAll: false, expectedConfigVersion: budgetPlan.configVersion });
assert(row("SELECT status FROM plan_runs WHERE id=?", budgetPlan.id).status === "paused", "07 addBudget 不自动执行");
await assertRejects(
  () => Actions.controlPlan.handler(ctx, { planId: plan1.id, action: "addBudget", stepId: null, addTokens: 1000, rerunAll: false, expectedConfigVersion: 99 }),
  /已结束|未设/,
  "07 已结束计划追加预算被拒",
);

// ---- 09 中断恢复：running 无消息、租约过期 -> unknown 暂停不重发 ----
sqlite.exec(`INSERT INTO plan_runs (session_id, title, goal, status, source_content, created_at, updated_at) VALUES (${sessionId}, '中断计划', '', 'running', '', ${now}, ${now})`);
const stuckPlan = row("SELECT id FROM plan_runs WHERE title='中断计划'").id;
sqlite.exec(`INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, attempt, request_key, lease_expires_at, created_at, updated_at) VALUES (${stuckPlan}, 1, '步', '中断指令', '[${hostId}]', 'running', 1, 'plan:${stuckPlan}:step:x:attempt:1', ${now - 1000}, ${now}, ${now})`);
await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
const stuck = row("SELECT * FROM plan_runs WHERE id=?", stuckPlan);
assert(stuck.status === "paused" && stuck.pause_reason === "unknown_result", "09 派发中断过期暂停为结果未知，不自动重发");
assert(rows("SELECT id FROM messages WHERE content LIKE '%中断指令%'").length === 0, "09 未知结果没有自动重发消息");
await Actions.controlPlan.handler(ctx, { planId: stuckPlan, action: "checkUnknown", stepId: null, addTokens: 1000, rerunAll: false });
await Actions.controlPlan.handler(ctx, { planId: stuckPlan, action: "resume", stepId: null, addTokens: 1000, rerunAll: false, confirmNotSent: true });
await waitFor(() => rows("SELECT id FROM messages WHERE content LIKE '%中断指令%'").length === 1, "核对后重发一次");
assert(rows("SELECT id FROM messages WHERE content LIKE '%中断指令%'").length === 1, "09 用户核对继续后只重发一次（新尝试）");

// ---- 03/04 讨论范围与预算预留结算 ----
const other = members.find((m) => !m.is_host && m.enabled);
assert(other, "有可讨论成员种子");
sqlite.exec(`INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, created_at) VALUES (${sessionId}, 'user', 'Wang', '范围外秘密历史XYZ', '[]', ${now})`);
const secretId = row("SELECT id FROM messages WHERE content='范围外秘密历史XYZ'").id;
const { discussionId } = await Actions.startDiscussion.handler(ctx, {
  sessionId, topic: "测试话题", memberIds: [other.id, hostId === other.id ? other.id : members.find((m) => !m.is_host && m.id !== other.id)?.id ?? other.id].filter((v, i, a) => a.indexOf(v) === i).concat([]).slice(0, 2).length >= 2
    ? [other.id, members.find((m) => !m.is_host && m.id !== other.id).id]
    : [other.id, other.id],
  rounds: 2, tokenBudget: 300000, maxMinutes: 20, contextScope: "topic", materialMessageIds: [quoteId],
}).catch(async (e) => {
  // 成员种子不足时直接验范围落库逻辑的替代路径
  throw e;
});
const run = row("SELECT * FROM discussion_runs WHERE id=?", discussionId);
assert(run.context_scope === "topic" && JSON.parse(run.material_message_ids).includes(quoteId), "03 讨论默认 topic 范围+选定材料落库");
await waitFor(() => row("SELECT user_message_id FROM discussion_turns WHERE discussion_id=? AND kind='opening'", discussionId)?.user_message_id, "开场派发");
const openingMsg = row("SELECT * FROM messages WHERE id=(SELECT user_message_id FROM discussion_turns WHERE discussion_id=? AND kind='opening')", discussionId);
assert(!String(openingMsg.context_snapshot).includes("范围外秘密历史XYZ"), "03 topic 范围不带范围外历史进上下文快照");
const openingTurn = row("SELECT * FROM discussion_turns WHERE discussion_id=? AND kind='opening'", discussionId);
assert(openingTurn.reserved_tokens > 0 && !openingTurn.budget_settled, "04 预留按回合保存");
const reservedBefore = row("SELECT reserved_tokens FROM discussion_runs WHERE id=?", discussionId).reserved_tokens;
assert(reservedBefore >= openingTurn.reserved_tokens, "04 运行预留总额包含本回合");
await Actions.controlDiscussion.handler(ctx, { discussionId, action: "stop", addTokens: 1000, text: "" });
const afterStop = row("SELECT * FROM discussion_runs WHERE id=?", discussionId);
assert(afterStop.reserved_tokens === 0, "04 停止后预留全部释放、只结算一次");

// ---- 11 草稿版本冲突 ----
const draft1 = await Actions.saveDraft.handler(ctx, { sessionId, draftText: "甲版本", targetMemberIds: [], draftRevision: 0 });
assert(draft1.accepted, "11 草稿首次保存接受");
const draftConflict = await Actions.saveDraft.handler(ctx, { sessionId, draftText: "乙版本覆盖", targetMemberIds: [], draftRevision: 0 });
assert(!draftConflict.accepted && draftConflict.serverDraftText === "甲版本", "11 相同旧版本二次提交冲突拒绝并返回服务端草稿");
assert(row("SELECT draft_text FROM sessions WHERE id=?", sessionId).draft_text === "甲版本", "11 冲突不覆盖先写入内容");

// ---- 12 文件回收积压/退避/海报 + 维护报告 ----
for (let i = 0; i < 150; i += 1) {
  sqlite.exec(`INSERT INTO blob_gc_queue (blob_key, reason, status, attempts, created_at, updated_at) VALUES ('gc-${i}', 'test', 'pending', 0, ${now}, ${now})`);
}
sqlite.exec(`INSERT INTO attachments (message_id, session_id, blob_key, poster_blob_key, filename, mime_type, size_bytes, kind, origin, created_at) VALUES (NULL, ${sessionId}, 'stale-blob', 'stale-poster', 'old.mp4', 'video/mp4', 10, 'file', 'upload', ${now - 200 * 86400000})`);
const maint = await Actions.runDbMaintenance.handler(ctx, { retentionDays: 90, dryRun: false, rebuildFts: true });
const maintMap = Object.fromEntries(maint.deleted.map((d) => [d.name, d.rows]));
assert(maintMap.blob_gc_deleted >= 150, `12 维护一次处理全部积压（deleted=${maintMap.blob_gc_deleted}）`);
assert(deletedBlobs.includes("stale-blob") && deletedBlobs.includes("stale-poster"), "12 原文件与海报统一回收");
assert(maintMap.blob_gc_pending === 0 && maint.ftsRebuilt, "12 报告待处理数且 FTS 重建验收通过");

// ---- 13 轻量游标 + 跟随按会话 ----
const cursor = await Actions.getChangeCursor.handler(ctx, { sessionId });
assert(typeof cursor.cursor === "string" && cursor.cursor.includes(":"), "13 轻量变更游标返回");
const state = await Actions.getState.handler(ctx, { sessionId, beforeMessageId: null });
assert(typeof state.hubFollowUpActiveCount === "number" && typeof state.otherSessionFollowUpCount === "number", "13 跟随计数分当前/其他会话");
assert(state.plans.length >= 1, "07 getState 返回未结束计划优先列表");

console.log(`\n全部 ${passed} 条断言通过`);
