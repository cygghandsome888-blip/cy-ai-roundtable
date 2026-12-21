// 第四轮审查 P0-P2 专项断言：零付费、不真实派发。内存 SQLite
// 跑全部迁移，Actions handler 直调，宿主全 mock。
// 运行：bun tests/check-review4.mjs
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
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('审查四', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='审查四'").id;
const waitFor = async (fn, msg) => {
  for (let i = 0; i < 150; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`等待超时：${msg}`);
};
const stepDraft = (over = {}) => ({
  id: null, title: "步", instruction: "做事", memberIds: [hostId], toolsEnabled: false,
  expectedOutput: "结论", modelSelections: {}, skillId: null, skillAuto: true,
  contextScope: "question", attachmentIds: [], quotes: [], ...over,
});
const mkPlan = ({ title, status = "paused", budget = null, actual = 0, version = 1, pauseReason = "" }) => {
  sqlite.query(`INSERT INTO plan_runs (session_id,title,goal,status,source_content,budget_tokens,actual_tokens,pause_reason,config_version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, title, "", status, "", budget, actual, pauseReason, version, now, now);
  return row("SELECT id FROM plan_runs WHERE title=?", title).id;
};
const mkStep = (planId, over = {}) => {
  const v = {
    stepIndex: 1, title: "步", instruction: "做事", memberIds: [hostId], status: "failed",
    userMessageId: null, replyMessageIds: [], failedMemberIds: [], error: null,
    attempt: 0, requestKey: null, leaseExpiresAt: null, archivedAt: null, ...over,
  };
  sqlite.query(`INSERT INTO plan_steps
    (plan_id,step_index,title,instruction,member_ids,status,user_message_id,reply_message_id,reply_message_ids,failed_member_ids,error,attempt,request_key,lease_expires_at,archived_at,expected_output,context_scope,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    planId, v.stepIndex, v.title, v.instruction, JSON.stringify(v.memberIds), v.status,
    v.userMessageId, v.replyMessageIds.at(-1) ?? null, JSON.stringify(v.replyMessageIds),
    JSON.stringify(v.failedMemberIds), v.error, v.attempt, v.requestKey, v.leaseExpiresAt,
    v.archivedAt, '结论', 'question', now, now,
  );
  return row("SELECT id FROM plan_steps WHERE plan_id=? AND step_index=? ORDER BY id DESC", planId, v.stepIndex).id;
};
const mkMessage = ({ senderType = "user", memberId = null, senderName = "Wang", content, targetMemberIds = [], replyToId = null, hostStatus = null, sourceKey = null }) => {
  sqlite.query(`INSERT INTO messages (session_id,sender_type,member_id,sender_name,content,target_member_ids,reply_to_id,host_status,source_key,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(sessionId, senderType, memberId, senderName, content, JSON.stringify(targetMemberIds), replyToId, hostStatus, sourceKey, now);
  return row("SELECT id FROM messages WHERE content=? ORDER BY id DESC", content).id;
};
const mkExecution = ({ userMessageId, memberId = hostId, status = "replied", attempt = 1, reserved = 1000, actual = 1000, replyMessageId = null, planId = null, planStepId = null, sourceKey = null, imageCount = 0, route = "relay" }) => {
  sqlite.query(`INSERT INTO message_executions
    (user_message_id,session_id,member_id,revision,attempt,route,status,source_key,reply_message_id,reserved_tokens,actual_total_tokens,usage_estimated,image_count,plan_id,plan_step_id,created_at,updated_at,settled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    userMessageId, sessionId, memberId, 1, attempt, route, status, sourceKey, replyMessageId,
    reserved, actual, actual === null ? 1 : 0, imageCount, planId, planStepId, now, now,
    status === "replied" || status === "failed" ? now : null,
  );
  return row("SELECT id FROM message_executions WHERE user_message_id=? AND member_id=? ORDER BY id DESC", userMessageId, memberId).id;
};
const planRow = (id) => row("SELECT * FROM plan_runs WHERE id=?", id);
const stepRow = (id) => row("SELECT * FROM plan_steps WHERE id=?", id);
const userMessagesWith = (text) => rows("SELECT * FROM messages WHERE session_id=? AND sender_type='user' AND content LIKE ?", sessionId, `%${text}%`);

// ---- P0-1 全失败换人：只派新人，旧成员执行次数不增 ----
{
  const planId = mkPlan({ title: "改派换人" });
  const stepId = mkStep(planId, { instruction: "改派换人指令", memberIds: [otherId], failedMemberIds: [otherId], error: "失败" });
  const beforeOtherExecs = row("SELECT COUNT(*) c FROM message_executions WHERE member_id=?", otherId).c;
  const { plan } = await Actions.updatePlan.handler(ctx, {
    planId, expectedConfigVersion: 1, title: "改派换人",
    steps: [stepDraft({ id: stepId, instruction: "改派换人指令", memberIds: [thirdId] })],
  });
  assert(JSON.parse(stepRow(stepId).failed_member_ids).join() === String(thirdId), "P0-1 编辑后待执行按最新名单重算为新人");
  await Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: plan.configVersion });
  await waitFor(() => stepRow(stepId).user_message_id, "改派后派发");
  const sent = row("SELECT * FROM messages WHERE id=?", stepRow(stepId).user_message_id);
  assert(JSON.parse(sent.target_member_ids).join() === String(thirdId), "P0-1 全失败换人后最终收件人只有新人");
  assert(row("SELECT COUNT(*) c FROM message_executions WHERE user_message_id=? AND member_id=?", sent.id, thirdId).c === 1, "P0-1 新人只执行一次");
  assert(row("SELECT COUNT(*) c FROM message_executions WHERE member_id=?", otherId).c === beforeOtherExecs, "P0-1 旧成员没有被再次调用");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
}

// ---- P0-1 移除最后失败成员：成果齐全直接结算，不重叫成功成员 ----
{
  const qId = mkMessage({ content: "移除失败成员原问题", targetMemberIds: [hostId, otherId], hostStatus: "failed" });
  const replyId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "已成功产出", replyToId: qId });
  const planId = mkPlan({ title: "移除失败成员" });
  const stepId = mkStep(planId, {
    instruction: "移除失败成员指令", memberIds: [hostId, otherId], status: "failed",
    userMessageId: qId, replyMessageIds: [replyId], failedMemberIds: [otherId], error: "部分失败",
  });
  const beforeMessages = userMessagesWith("移除失败成员指令").length;
  const beforeHostExecs = row("SELECT COUNT(*) c FROM message_executions WHERE member_id=?", hostId).c;
  const { plan } = await Actions.updatePlan.handler(ctx, {
    planId, expectedConfigVersion: 1, title: "移除失败成员",
    steps: [stepDraft({ id: stepId, instruction: "移除失败成员指令", memberIds: [hostId] })],
  });
  assert(JSON.parse(stepRow(stepId).failed_member_ids).length === 0, "P0-1 移除失败成员后待执行为空");
  assert(String(stepRow(stepId).error).includes("直接结算"), "P0-1 编辑时明示成果齐全将直接结算");
  await Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: plan.configVersion });
  await waitFor(() => planRow(planId).status === "done", "移除失败成员计划完成");
  assert(stepRow(stepId).status === "done", "P0-1 成果齐全步骤直接 done");
  assert(userMessagesWith("移除失败成员指令").length === beforeMessages, "P0-1 直接结算没有发出新请求");
  assert(row("SELECT COUNT(*) c FROM message_executions WHERE member_id=?", hostId).c === beforeHostExecs, "P0-1 已成功成员没有被重复调用");
}

// ---- P0-1 改指令时明示旧成果复用 ----
{
  const qId = mkMessage({ content: "改指令原问题", targetMemberIds: [hostId, otherId], hostStatus: "failed" });
  const replyId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "旧输入产出", replyToId: qId });
  const planId = mkPlan({ title: "改指令复用" });
  const stepId = mkStep(planId, {
    instruction: "旧指令", memberIds: [hostId, otherId], replyMessageIds: [replyId], failedMemberIds: [otherId],
  });
  await Actions.updatePlan.handler(ctx, {
    planId, expectedConfigVersion: 1, title: "改指令复用",
    steps: [stepDraft({ id: stepId, instruction: "新指令", memberIds: [hostId, otherId], outputMode: "reuse" })],
  });
  assert(JSON.parse(stepRow(stepId).reply_message_ids).includes(replyId), "P0-1 改指令保留可复用旧产出");
  assert(String(stepRow(stepId).error).includes("已选择保留旧成果") && String(stepRow(stepId).error).includes("只补未完成"), "P0-1 改指令选保留后明示旧产出基于旧输入只补未完成");
  assert(JSON.parse(stepRow(stepId).failed_member_ids).join() === String(otherId), "P0-1 改指令后只补未成功成员");
}

// ---- P0-2 版本必填、追加预算递增、saving 拦截 ----
{
  const planId = mkPlan({ title: "版本保护", status: "awaiting_confirmation", budget: 100000 });
  const stepId = mkStep(planId, { status: "draft", instruction: "版本指令" });
  await assertRejects(
    () => Actions.updatePlan.handler(ctx, { planId, title: "缺版本", steps: [stepDraft({ id: stepId, instruction: "版本指令" })] }),
    /expectedConfigVersion/, "P0-2 保存缺版本被拒",
  );
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId, action: "confirm" }),
    /expectedConfigVersion/, "P0-2 确认缺版本被拒",
  );
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId, action: "addBudget", addTokens: 1000 }),
    /expectedConfigVersion/, "P0-2 追加预算缺版本被拒",
  );
  await Actions.controlPlan.handler(ctx, { planId, action: "addBudget", addTokens: 1000, expectedConfigVersion: 1 });
  assert(planRow(planId).config_version === 2 && planRow(planId).budget_tokens === 101000, "P0-2 追加预算参与版本比较并递增版本");
  await assertRejects(
    () => Actions.updatePlan.handler(ctx, { planId, expectedConfigVersion: 1, title: "旧编辑稿", steps: [stepDraft({ id: stepId, instruction: "旧稿指令" })] }),
    /v1.*v2|配置已变化/, "P0-2 追加预算后旧编辑稿不能覆盖",
  );
  sqlite.exec(`UPDATE plan_runs SET saving_token='test-save', saving_lease_expires_at=${now + 60000} WHERE id=${planId}`);
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: 2 }),
    /保存中/, "P0-2 saving 期间确认被拦截",
  );
  await assertRejects(
    () => Actions.updatePlan.handler(ctx, { planId, expectedConfigVersion: 2, title: "并发保存", steps: [stepDraft({ id: stepId, instruction: "版本指令" })] }),
    /保存中/, "P0-2 saving 期间另一端保存被拦截",
  );
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId, action: "addBudget", addTokens: 1000, expectedConfigVersion: 2 }),
    /保存中/, "P0-2 saving 期间追加预算被拦截",
  );
  sqlite.exec(`UPDATE plan_runs SET saving_token=NULL, saving_lease_expires_at=NULL WHERE id=${planId}`);
}

// ---- P0-3 过程话不结算；结论补录后移交；迟到材料提示不自动重跑 ----
{
  const planId = mkPlan({ title: "过程回复", status: "running" });
  const qId = mkMessage({ content: "过程回复第一步问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const processId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "我先看一下图片，稍等", replyToId: qId });
  const execId = mkExecution({ userMessageId: qId, replyMessageId: processId, actual: 100 });
  sqlite.query(`INSERT INTO hub_dispatches (user_message_id,session_id,member_id,hub_agent_id,hub_channel_id,hub_message_id,status,execution_id,hub_reply_message_id,hub_last_reply_message_id,last_reply_at,follow_up_closed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(qId, sessionId, hostId, 1, 1, 1, "done", execId, processId, processId, now, null, now, now);
  const step1 = mkStep(planId, { stepIndex: 1, instruction: "分析图片", memberIds: [hostId], status: "running", userMessageId: qId, replyMessageIds: [processId] });
  const step2 = mkStep(planId, { stepIndex: 2, instruction: "复核结论", memberIds: [hostId], status: "pending" });
  await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
  assert(stepRow(step1).status === "running", "P0-3 过程话不结算计划步骤");
  assert(stepRow(step2).user_message_id === null, "P0-3 过程话不触发下一步派发");
  const conclusionId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "结论：图片主体清晰，建议保留当前构图。", replyToId: qId });
  sqlite.exec(`UPDATE hub_dispatches SET hub_last_reply_message_id=${conclusionId}, last_reply_at=${now}, follow_up_closed_at=${now} WHERE user_message_id=${qId}`);
  await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
  await waitFor(() => stepRow(step1).status === "done" && stepRow(step2).user_message_id, "结论落地后推进");
  assert(JSON.parse(stepRow(step1).reply_message_ids).includes(processId) && JSON.parse(stepRow(step1).reply_message_ids).includes(conclusionId), "P0-3 同执行过程话与结论持续补录进成果清单");
  const step2Msg = row("SELECT * FROM messages WHERE id=?", stepRow(step2).user_message_id);
  assert(step2Msg.content.includes("结论：图片主体清晰"), "P0-3 下一步收到结论材料");
  const late = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "补充结论：边缘还有一处细节需要留意。", images: [],
    replyToMessageId: qId, sessionId, usageInputTokens: null, usageOutputTokens: null,
    usageTotalTokens: null, durationMs: null, reasoningText: "", toolTrace: [], executionId: execId, revision: 1,
  });
  assert(late.accepted === true, "P0-3 同执行迟到补充正常补录");
  assert(JSON.parse(stepRow(step1).reply_message_ids).includes(late.messageId), "P0-3 迟到材料进入已完成步骤成果清单");
  assert(rows("SELECT id FROM messages WHERE source_key=?", `plan-late-material:${step1}:${late.messageId}`).length === 1, "P0-3 下一步已发出时提示新材料且只提示一次");
  assert(stepRow(step2).status === "running" && stepRow(step2).user_message_id === step2Msg.id, "P0-3 迟到材料不自动重跑下一步");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
}

// ---- P1-4 0040/0041 旧库重复步骤归档 + 主库有效步骤全程 ----
{
  const old = new Database(":memory:");
  applyMigrations(old, migrationFiles.filter((f) => f < "0040"));
  old.exec(`INSERT INTO sessions (title,created_at,updated_at) VALUES ('旧库',${now},${now})`);
  const oldSession = old.query("SELECT id FROM sessions").get().id;
  old.exec(`INSERT INTO plan_runs (session_id,title,status,created_at,updated_at) VALUES (${oldSession},'旧计划','paused',${now},${now})`);
  const oldPlan = old.query("SELECT id FROM plan_runs").get().id;
  old.exec(`INSERT INTO plan_steps (plan_id,step_index,title,instruction,member_ids,status,created_at,updated_at) VALUES (${oldPlan},1,'有效步','做事','[1]','pending',${now},${now})`);
  old.exec(`INSERT INTO plan_steps (plan_id,step_index,title,instruction,member_ids,status,created_at,updated_at) VALUES (${oldPlan},1,'重复步','旧事','[1]','pending',${now},${now})`);
  applyMigrations(old, migrationFiles.filter((f) => f >= "0040"));
  const oldSteps = old.query("SELECT * FROM plan_steps WHERE plan_id=? ORDER BY id").all(oldPlan);
  assert(oldSteps.length === 2, "P1-4 旧库重复步骤历史行保留");
  assert(oldSteps.some((s) => s.step_index === 1 && s.archived_at === null), "P1-4 旧库有效步骤保留正序号");
  assert(oldSteps.some((s) => s.step_index < 0 && s.status === "cancelled" && s.archived_at !== null), "P1-4 0040 历史行经 0041 明确归档标记");
  old.close();

  const planId = mkPlan({ title: "归档兼容", status: "awaiting_confirmation" });
  const archivedId = mkStep(planId, { stepIndex: -99, instruction: "历史重复指令", status: "cancelled", archivedAt: now });
  const stepId = mkStep(planId, { stepIndex: 1, instruction: "归档兼容有效指令", status: "draft" });
  const { plan: edited } = await Actions.updatePlan.handler(ctx, {
    planId, expectedConfigVersion: 1, title: "归档兼容",
    steps: [stepDraft({ id: stepId, instruction: "归档兼容有效指令" })],
  });
  assert(row("SELECT id FROM plan_steps WHERE id=?", archivedId), "P1-4 编辑清理不删除历史归档行");
  assert(edited.steps.length === 1 && edited.archivedStepCount === 1, "P1-4 计划列表只展示有效步骤并计数归档行");
  await Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: edited.configVersion });
  await waitFor(() => stepRow(stepId).user_message_id, "归档兼容有效步派发");
  assert(userMessagesWith("历史重复指令").length === 0, "P1-4 历史归档步骤永不派发");
  const qId = stepRow(stepId).user_message_id;
  const replyId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "有效步完成", replyToId: qId });
  sqlite.exec(`UPDATE message_executions SET status='replied', actual_total_tokens=100, reply_message_id=${replyId} WHERE user_message_id=${qId}`);
  await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
  await waitFor(() => planRow(planId).status === "done", "归档兼容计划完成");
  assert(stepRow(archivedId).status === "cancelled" && stepRow(archivedId).archived_at !== null, "P1-4 完成全程归档行保持历史状态");
}

// ---- P1-5 未知派发：查询只取证；证据决定恢复 ----
{
  // 已知 userMessageId + 已回复执行：查询不推进，继续结算不重发。
  const planId = mkPlan({ title: "未知已回复", status: "paused", pauseReason: "manual" });
  const qId = mkMessage({ content: "未知已回复问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const replyId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "未知已回复结论", replyToId: qId });
  mkExecution({ userMessageId: qId, replyMessageId: replyId, actual: 100 });
  const stepId = mkStep(planId, { instruction: "未知已回复指令", status: "running", userMessageId: qId, leaseExpiresAt: now - 1000 });
  const before = userMessagesWith("未知已回复指令").length;
  await Actions.controlPlan.handler(ctx, { planId, action: "checkUnknown" });
  assert(planRow(planId).status === "paused" && stepRow(stepId).status === "running", "P1-5 查询状态只取证不推进");
  assert(String(stepRow(stepId).error).includes("已有成员回复"), "P1-5 已知消息编号可核对执行记录为已回复待结算");
  await Actions.controlPlan.handler(ctx, { planId, action: "resume" });
  await waitFor(() => planRow(planId).status === "done", "未知已回复结算完成");
  assert(userMessagesWith("未知已回复指令").length === before, "P1-5 已回复证据恢复不重发");

  // 手动暂停 + 无消息 + 认领过期：不用暂停原因代替证据。
  const plan2 = mkPlan({ title: "未知未发出", status: "paused", pauseReason: "manual" });
  const step2 = mkStep(plan2, { instruction: "未知未发出指令", status: "running", leaseExpiresAt: now - 1000, requestKey: `plan:${plan2}:step:unknown:attempt:1` });
  await Actions.controlPlan.handler(ctx, { planId: plan2, action: "checkUnknown" });
  assert(planRow(plan2).status === "paused" && String(stepRow(step2).error).includes("本地没有"), "P1-5 查询区分本地无消息的结果不明");
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId: plan2, action: "resume" }),
    /确认未发出/, "P1-5 手动暂停有未定尝试也不能直接重发",
  );
  await Actions.controlPlan.handler(ctx, { planId: plan2, action: "resume", confirmNotSent: true });
  await waitFor(() => stepRow(step2).user_message_id, "确认未发出后重发");
  assert(userMessagesWith("未知未发出指令").length === 1, "P1-5 确认未发出后只重发一次");
  await Actions.controlPlan.handler(ctx, { planId: plan2, action: "cancel" });

  // 认领未过期：查询/继续都拒绝重试。
  const plan3 = mkPlan({ title: "未知认领中", status: "paused", pauseReason: "unknown_result" });
  const step3 = mkStep(plan3, { instruction: "未知认领中指令", status: "running", leaseExpiresAt: now + 60000 });
  await Actions.controlPlan.handler(ctx, { planId: plan3, action: "checkUnknown" });
  assert(String(stepRow(step3).error).includes("认领未过期"), "P1-5 查询区分派发认领进行中");
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId: plan3, action: "resume", confirmNotSent: true }),
    /认领未过期/, "P1-5 认领未过期即使确认未发出也拒绝重试",
  );

  // 本地已建消息但无执行记录：需确认未发出。
  const plan4 = mkPlan({ title: "未知本地消息", status: "paused", pauseReason: "manual" });
  const localQ = mkMessage({ content: "未知本地消息问题", targetMemberIds: [hostId], hostStatus: "pending" });
  const step4 = mkStep(plan4, { instruction: "未知本地消息指令", status: "running", userMessageId: localQ, leaseExpiresAt: now - 1000 });
  await Actions.controlPlan.handler(ctx, { planId: plan4, action: "checkUnknown" });
  assert(String(stepRow(step4).error).includes("本地已建消息") && String(stepRow(step4).error).includes("没有执行记录"), "P1-5 查询区分本地已建但未确认提交上游");
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId: plan4, action: "resume" }),
    /确认未发出/, "P1-5 本地消息无执行记录需确认未发出才重发",
  );
}

// ---- P1-6 预算 0、已完成计划重生成关联记账、生图次数 ----
{
  sqlite.exec(`INSERT INTO sessions (title,cost_budget_tokens,created_at,updated_at) VALUES ('零预算会话',0,${now},${now})`);
  const zeroSession = row("SELECT id FROM sessions WHERE title='零预算会话'").id;
  sqlite.query(`INSERT INTO messages (session_id,sender_type,sender_name,content,target_member_ids,host_status,created_at) VALUES (?,'user','Wang','零预算问题',?,'replied',?)`)
    .run(zeroSession, JSON.stringify([hostId]), now);
  const zeroQ = row("SELECT id FROM messages WHERE content='零预算问题'").id;
  sqlite.query(`INSERT INTO messages (session_id,sender_type,member_id,sender_name,content,target_member_ids,reply_to_id,created_at) VALUES (?,'member',?,'Muse 总管','零预算旧回复','[]',?,?)`)
    .run(zeroSession, hostId, zeroQ, now);
  const zeroReply = row("SELECT id FROM messages WHERE content='零预算旧回复'").id;
  const zeroRegen = await Actions.regenerateReply.handler(ctx, { messageId: zeroReply });
  assert(zeroRegen.hostStatus === "failed", "P1-6 会话预算 0 是真实限额并拦截重生成");
  assert(row("SELECT superseded_at FROM messages WHERE id=?", zeroReply).superseded_at === null, "P1-6 零预算拦截恢复旧回复");

  const planId = mkPlan({ title: "已完成计划重生成", status: "done", budget: 100000, actual: 1000 });
  const qId = mkMessage({ content: "已完成计划问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const replyId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "已完成计划旧回复", replyToId: qId });
  const stepId = mkStep(planId, { instruction: "已完成计划指令", status: "done", userMessageId: qId, replyMessageIds: [replyId] });
  mkExecution({ userMessageId: qId, replyMessageId: replyId, actual: 1000, planId, planStepId: stepId });
  const regen = await Actions.regenerateReply.handler(ctx, { messageId: replyId });
  assert(regen.hostStatus === "pending", "P1-6 已完成计划回复可重生成");
  const newExec = row("SELECT * FROM message_executions WHERE user_message_id=? ORDER BY id DESC", qId);
  assert(newExec.plan_id === planId && newExec.plan_step_id === stepId, "P1-6 重生成保留原计划与步骤关联");
  const posted = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "已完成计划新回复", images: [], replyToMessageId: qId, sessionId,
    usageInputTokens: 500, usageOutputTokens: 200, usageTotalTokens: 700, durationMs: null,
    reasoningText: "", toolTrace: [], executionId: newExec.id, revision: 1,
  });
  assert(posted.accepted === true && planRow(planId).actual_tokens === 1700, "P1-6 已完成计划重生成用量按执行记入原计划一次");
  await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "已完成计划补充", images: [], replyToMessageId: qId, sessionId,
    usageInputTokens: null, usageOutputTokens: null, usageTotalTokens: 999, durationMs: null,
    reasoningText: "", toolTrace: [], executionId: newExec.id, revision: 1,
  }).catch(() => undefined);
  assert(planRow(planId).actual_tokens === 1700, "P1-6 同执行后续补充不重复记计划用量");

  const zeroPlan = mkPlan({ title: "零预算计划", status: "done", budget: 0, actual: 0 });
  const zq = mkMessage({ content: "零预算计划问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const zr = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "零预算计划旧回复", replyToId: zq });
  const zstep = mkStep(zeroPlan, { instruction: "零预算计划指令", status: "done", userMessageId: zq, replyMessageIds: [zr] });
  mkExecution({ userMessageId: zq, replyMessageId: zr, actual: 0, planId: zeroPlan, planStepId: zstep });
  const zeroPlanRegen = await Actions.regenerateReply.handler(ctx, { messageId: zr });
  assert(zeroPlanRegen.hostStatus === "failed", "P1-6 计划预算 0 拦截已完成计划重生成");

  // 生图独立消耗记录的统计口径（真实生成路径零付费不触发）。
  const imgQ = mkMessage({ content: "生图统计问题", targetMemberIds: [otherId], hostStatus: "replied" });
  const imgReply = mkMessage({ senderType: "member", memberId: otherId, senderName: "生图座位", content: "图片", replyToId: imgQ });
  mkExecution({ userMessageId: imgQ, memberId: otherId, attempt: 2, reserved: 0, actual: null, replyMessageId: imgReply, sourceKey: "image-regen:test-claim", imageCount: 1, route: "image-regen" });
  sqlite.exec(`INSERT OR IGNORE INTO message_executions (user_message_id,session_id,member_id,revision,attempt,route,status,source_key,reply_message_id,reserved_tokens,actual_total_tokens,usage_estimated,image_count,created_at,updated_at,settled_at)
    VALUES (${imgQ},${sessionId},${otherId},1,3,'image-regen','replied','image-regen:test-claim',${imgReply},0,NULL,1,1,${now},${now},${now})`);
  assert(row("SELECT COUNT(*) c FROM message_executions WHERE source_key='image-regen:test-claim'").c === 1, "P1-6 生图幂等复用不产生第二条消耗记录");
  const state = await Actions.getState.handler(ctx, { sessionId, beforeMessageId: null });
  assert(state.cost.imageGenerations === 1 && state.cost.imageCostUnknown === 1, "P1-6 无可比用量时单列生图次数与未知成本次数");
}

// ---- P1-7 讨论收尾预算 ----
{
  const mkDiscussion = ({ topic, phase, budget, summaryMessageId = null, budgetStatus = "ok", budgetPausedPhase = "", materialMessageIds = [] }) => {
    sqlite.query(`INSERT INTO discussion_runs (session_id,topic,status,phase,current_round,total_rounds,member_ids,host_member_id,token_budget,tokens_used,reserved_tokens,budget_status,budget_paused_phase,summary_message_id,context_scope,material_message_ids,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      sessionId, topic, "running", phase, 1, 1, JSON.stringify([hostId, otherId]), hostId,
      budget, 0, 0, budgetStatus, budgetPausedPhase, summaryMessageId, "topic", JSON.stringify(materialMessageIds), now, now,
    );
    return row("SELECT id FROM discussion_runs WHERE topic=?", topic).id;
  };
  const mkTurn = (discussionId, kind, over = {}) => {
    sqlite.query(`INSERT INTO discussion_turns (discussion_id,kind,round,member_id,status,vote,attempts,reserved_tokens,budget_settled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      discussionId, kind, 1, over.memberId ?? hostId, over.status ?? "pending", over.vote ?? "",
      over.attempts ?? 0, over.reservedTokens ?? 0, over.budgetSettled ? 1 : 0, now, now,
    );
    return row("SELECT id FROM discussion_turns WHERE discussion_id=? ORDER BY id DESC", discussionId).id;
  };

  // 投票只按自身预留，不再重复留总结额度。
  const summaryId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "讨论总结保留", replyToId: null });
  const voteDisc = mkDiscussion({ topic: "投票不重复预留", phase: "vote", budget: 5000, summaryMessageId: summaryId });
  const voteTurn = mkTurn(voteDisc, "vote");
  await Actions.controlDiscussion.handler(ctx, { discussionId: voteDisc, action: "addBudget", text: "", addTokens: 1000 });
  await waitFor(() => row("SELECT user_message_id FROM discussion_turns WHERE id=?", voteTurn)?.user_message_id, "投票派发");
  assert(row("SELECT status FROM discussion_turns WHERE id=?", voteTurn).status === "running", "P1-7 投票余额够自身预留即可派发，不重复预留总结");
  await Actions.controlDiscussion.handler(ctx, { discussionId: voteDisc, action: "stop", text: "", addTokens: 1000 });

  // 总结预留不足：暂停后重复同步不重复认领/派发。
  const summaryDisc = mkDiscussion({ topic: "总结预留不足", phase: "summary", budget: 100 });
  const summaryTurn = mkTurn(summaryDisc, "summary");
  await Actions.controlDiscussion.handler(ctx, { discussionId: summaryDisc, action: "addBudget", text: "", addTokens: 1000 });
  const afterFirst = row("SELECT * FROM discussion_turns WHERE id=?", summaryTurn);
  assert(afterFirst.status === "pending" && afterFirst.attempts === 0 && afterFirst.user_message_id === null, "P1-7 总结预算不足不派发且尝试次数回滚");
  assert(row("SELECT budget_paused_phase FROM discussion_runs WHERE id=?", summaryDisc).budget_paused_phase === "summary", "P1-7 总结预算暂停记录阶段");
  await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
  await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
  const afterSync = row("SELECT * FROM discussion_turns WHERE id=?", summaryTurn);
  assert(afterSync.attempts === 0 && afterSync.user_message_id === null, "P1-7 总结预留不足时重复同步不重复认领");
  await Actions.controlDiscussion.handler(ctx, { discussionId: summaryDisc, action: "stop", text: "", addTokens: 1000 });

  // 投票预算不足：按已有票数结束，总结保留。
  const finishDisc = mkDiscussion({ topic: "投票不足收尾", phase: "vote", budget: 10, summaryMessageId: summaryId, budgetStatus: "paused", budgetPausedPhase: "vote" });
  mkTurn(finishDisc, "vote", { status: "done", vote: "赞成", budgetSettled: true });
  const pendingVote = mkTurn(finishDisc, "vote", { memberId: otherId });
  await Actions.controlDiscussion.handler(ctx, { discussionId: finishDisc, action: "finishVote", text: "", addTokens: 1000 });
  await waitFor(() => row("SELECT status FROM discussion_runs WHERE id=?", finishDisc).status === "done", "按已有票数结束");
  assert(row("SELECT status FROM discussion_turns WHERE id=?", pendingVote).status === "skipped", "P1-7 投票不足未表态回合跳过");
  assert(row("SELECT summary_message_id FROM discussion_runs WHERE id=?", finishDisc).summary_message_id === summaryId, "P1-7 按已有票数结束保留总结");
  assert(rows("SELECT id FROM messages WHERE content LIKE '%成员表态：赞成 1%'").length >= 1, "P1-7 按已有票数计票结束");

  // 预留估算含选定材料：大材料使发言预留显著增大并暂停。
  const materialId = mkMessage({ content: "材".repeat(40000) });
  const materialDisc = mkDiscussion({ topic: "材料预留", phase: "round", budget: 50000, materialMessageIds: [materialId] });
  const speechTurn = mkTurn(materialDisc, "speech");
  await Actions.controlDiscussion.handler(ctx, { discussionId: materialDisc, action: "addBudget", text: "", addTokens: 1000 });
  const speech = row("SELECT * FROM discussion_turns WHERE id=?", speechTurn);
  assert(speech.status === "pending" && String(speech.error).includes("预算不足"), "P1-7 选定大材料计入预留后预算不足暂停");
  const reserveMatch = String(speech.error).match(/本回合需预留约 (\d+)/);
  assert(reserveMatch && Number(reserveMatch[1]) > 30000, "P1-7 预留估算包含选定材料而非只算回合指令");
  await Actions.controlDiscussion.handler(ctx, { discussionId: materialDisc, action: "stop", text: "", addTokens: 1000 });
}

console.log(`\n全部 ${passed} 条断言通过`);
