// 第五轮审查专项断言：零付费、不真实派发。内存 SQLite 跑全部
// 迁移，Actions handler 直调，宿主全 mock。过程回复按真实入库
// 顺序模拟（processing 入库→推进→done），不直接构造 done。
// 运行：bun tests/check-review5.mjs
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
let batchHook = null;
const db = new Proxy(rawDb, {
  get(target, prop) {
    if (prop === "batch") return async (stmts) => {
      if (batchHook) { const hook = batchHook; batchHook = null; await hook(); }
      let r; for (const st of stmts) r = await st; return r;
    };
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
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('审查五', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='审查五'").id;
const waitFor = async (fn, msg) => {
  for (let i = 0; i < 150; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`等待超时：${msg}`);
};
const stepDraft = (over = {}) => ({
  id: null, title: "步", instruction: "做事", memberIds: [hostId], toolsEnabled: false,
  expectedOutput: "结论", modelSelections: {}, skillId: null, skillAuto: true,
  contextScope: "question", attachmentIds: [], quotes: [], outputMode: null, ...over,
});
const mkPlan = ({ title, status = "paused", budget = null, actual = 0, version = 1, pauseReason = "" }) => {
  // 0043 基线语义：构造时已有的 actual 记为账本基线（迁移回填同口径）。
  sqlite.query(`INSERT INTO plan_runs (session_id,title,goal,status,source_content,budget_tokens,actual_tokens,accounting_baseline_tokens,pause_reason,config_version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, title, "", status, "", budget, actual, actual, pauseReason, version, now, now);
  return row("SELECT id FROM plan_runs WHERE title=?", title).id;
};
const mkStep = (planId, over = {}) => {
  const v = {
    stepIndex: 1, title: "步", instruction: "做事", memberIds: [hostId], status: "failed",
    userMessageId: null, replyMessageIds: [], failedMemberIds: [], error: null,
    attempt: 0, requestKey: null, leaseExpiresAt: null, archivedAt: null, outputMode: "", ...over,
  };
  sqlite.query(`INSERT INTO plan_steps
    (plan_id,step_index,title,instruction,member_ids,status,user_message_id,reply_message_id,reply_message_ids,failed_member_ids,error,attempt,request_key,lease_expires_at,archived_at,expected_output,context_scope,output_mode,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    planId, v.stepIndex, v.title, v.instruction, JSON.stringify(v.memberIds), v.status,
    v.userMessageId, v.replyMessageIds.at(-1) ?? null, JSON.stringify(v.replyMessageIds),
    JSON.stringify(v.failedMemberIds), v.error, v.attempt, v.requestKey, v.leaseExpiresAt,
    v.archivedAt, "结论", "question", v.outputMode, now, now,
  );
  return row("SELECT id FROM plan_steps WHERE plan_id=? AND step_index=? ORDER BY id DESC", planId, v.stepIndex).id;
};
const mkMessage = ({ senderType = "user", memberId = null, senderName = "Wang", content, targetMemberIds = [], replyToId = null, hostStatus = null, sourceKey = null, supersededAt = null }) => {
  sqlite.query(`INSERT INTO messages (session_id,sender_type,member_id,sender_name,content,target_member_ids,reply_to_id,host_status,source_key,superseded_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, senderType, memberId, senderName, content, JSON.stringify(targetMemberIds), replyToId, hostStatus, sourceKey, supersededAt, now);
  return row("SELECT id FROM messages WHERE content=? ORDER BY id DESC", content).id;
};
const mkExecution = ({ userMessageId, memberId = hostId, status = "replied", attempt = 1, reserved = 1000, actual = 1000, replyMessageId = null, planId = null, planStepId = null, route = "relay" }) => {
  sqlite.query(`INSERT INTO message_executions
    (user_message_id,session_id,member_id,revision,attempt,route,status,reply_message_id,reserved_tokens,actual_total_tokens,usage_estimated,plan_id,plan_step_id,created_at,updated_at,settled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    userMessageId, sessionId, memberId, 1, attempt, route, status, replyMessageId,
    reserved, actual, actual === null ? 1 : 0, planId, planStepId, now, now,
    status === "replied" || status === "failed" ? now : null,
  );
  return row("SELECT id FROM message_executions WHERE user_message_id=? AND member_id=? ORDER BY id DESC", userMessageId, memberId).id;
};
const planRow = (id) => row("SELECT * FROM plan_runs WHERE id=?", id);
const stepRow = (id) => row("SELECT * FROM plan_steps WHERE id=?", id);
const userMessagesWith = (text) => rows("SELECT * FROM messages WHERE session_id=? AND sender_type='user' AND content LIKE ?", sessionId, `%${text}%`);
const sync = () => Actions.syncDirect.handler(ctx, {}).catch(() => undefined);

// ---- 1) Hub 首条进度真实入库顺序：processing 入库→推进→done ----
{
  const planId = mkPlan({ title: "首条进度", status: "running" });
  const qId = mkMessage({ content: "首条进度第一步问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const processId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "我先看一下图片，稍等", replyToId: qId });
  const execId = mkExecution({ userMessageId: qId, replyMessageId: processId, actual: 100, planId });
  // 真实顺序：同步认领后派发行是 processing，回复已入库并触发
  // 推进，done 还没标。旧断言直接构造 done，跳过了这一刻。
  sqlite.query(`INSERT INTO hub_dispatches (user_message_id,session_id,member_id,hub_agent_id,hub_channel_id,hub_message_id,status,execution_id,hub_reply_message_id,last_reply_at,follow_up_closed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(qId, sessionId, hostId, 1, 1, 9001, "processing", execId, 9002, now, null, now, now);
  const step1 = mkStep(planId, { stepIndex: 1, instruction: "首条进度分析图片", status: "running", userMessageId: qId, replyMessageIds: [processId] });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step1} WHERE id=${execId}`);
  const step2 = mkStep(planId, { stepIndex: 2, instruction: "首条进度复核结论", status: "pending" });
  await sync();
  assert(stepRow(step1).status === "running", "1 processing 入库时过程话不结算步骤");
  assert(stepRow(step2).user_message_id === null && userMessagesWith("首条进度复核结论").length === 0, "1 进度回复后下游派发为零");
  // 外层同步标 done，同批结论补入并关门，统一推进只派一次。
  const conclusionId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "结论：图片主体清晰，建议保留构图。", replyToId: qId });
  sqlite.exec(`UPDATE hub_dispatches SET status='done', hub_last_reply_message_id=9003, last_reply_at=${now}, follow_up_closed_at=${now} WHERE user_message_id=${qId}`);
  await sync();
  await waitFor(() => stepRow(step1).status === "done" && stepRow(step2).user_message_id, "结论后推进");
  assert(userMessagesWith("首条进度复核结论").length === 1, "1 结论可用后下游只派一次");
  const step2Msg = row("SELECT * FROM messages WHERE id=?", stepRow(step2).user_message_id);
  assert(step2Msg.content.includes("结论：图片主体清晰"), "1 下一步收到结论而非只有过程话");
  assert(JSON.parse(stepRow(step1).reply_message_ids).includes(conclusionId), "1 结论补录进成果清单");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });

  // 普通完整答复在 processing 阶段仍及时推进，不等 done/跟随窗口。
  const plan2 = mkPlan({ title: "完整答复及时", status: "running" });
  const q2 = mkMessage({ content: "完整答复第一步问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const answerId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "结论：方案可行，按第二步复核即可。", replyToId: q2 });
  const exec2 = mkExecution({ userMessageId: q2, replyMessageId: answerId, actual: 100, planId: plan2 });
  sqlite.query(`INSERT INTO hub_dispatches (user_message_id,session_id,member_id,hub_agent_id,hub_channel_id,hub_message_id,status,execution_id,hub_reply_message_id,last_reply_at,follow_up_closed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(q2, sessionId, hostId, 1, 1, 9011, "processing", exec2, 9012, now, null, now, now);
  const s1 = mkStep(plan2, { stepIndex: 1, instruction: "完整答复分析", status: "running", userMessageId: q2, replyMessageIds: [answerId] });
  const s2 = mkStep(plan2, { stepIndex: 2, instruction: "完整答复复核", status: "pending" });
  await sync();
  await waitFor(() => stepRow(s1).status === "done" && stepRow(s2).user_message_id, "完整答复推进");
  assert(userMessagesWith("完整答复复核").length === 1, "1 完整答复 processing 阶段及时推进一次");
  await Actions.controlPlan.handler(ctx, { planId: plan2, action: "cancel" });
}

// ---- 2) 手动恢复三时点 + 交叉情形 ----
{
  const mkRecovery = (title, over = {}) => {
    const planId = mkPlan({ title, status: "paused", pauseReason: "unknown_result" });
    const stepId = mkStep(planId, {
      instruction: `${title}指令`, status: "running", attempt: 1,
      requestKey: `plan:${planId}:step:recovery:attempt:1`,
      leaseExpiresAt: now + 10 * 60_000, ...over,
    });
    return { planId, stepId };
  };
  // 时点 A：消息已建、执行未登记、认领有效 → 禁止重发。
  {
    const { planId, stepId } = mkRecovery("恢复A");
    mkMessage({ content: "恢复A已建消息", targetMemberIds: [hostId], hostStatus: "pending", sourceKey: `plan:${planId}:step:recovery:attempt:1` });
    await Actions.controlPlan.handler(ctx, { planId, action: "checkUnknown" });
    assert(String(stepRow(stepId).error).includes("认领未过期") && String(stepRow(stepId).error).includes("执行记录尚未建立"), "2A 查询如实说明消息已建执行未登记");
    await assertRejects(
      () => Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true }),
      /认领未过期/, "2A 认领有效且有本地消息时手动恢复禁止重发",
    );
    assert(stepRow(stepId).status === "running" && stepRow(stepId).attempt === 1, "2A 原尝试未被重置");
    assert(userMessagesWith("恢复A指令").length === 0, "2A 没有重复派发");
    // 认领过期后确认未发出：只重发一次，尝试号递增。
    sqlite.exec(`UPDATE plan_steps SET lease_expires_at=${now - 1000} WHERE id=${stepId}`);
    await Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true });
    await waitFor(() => stepRow(stepId).user_message_id, "2A 过期后重发");
    assert(userMessagesWith("恢复A指令").length === 1 && stepRow(stepId).attempt === 2, "2A 过期确认后只派发一次");
    await assertRejects(
      () => Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true }),
      /只有已暂停|认领未过期/, "2A 新尝试在途时再次恢复被拒不重复派发",
    );
    assert(userMessagesWith("恢复A指令").length === 1, "2A 两端先后恢复仍只派一次");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
  // 时点 B：执行已登记 pending、无派发记录。
  {
    const { planId, stepId } = mkRecovery("恢复B");
    const qId = mkMessage({ content: "恢复B已建消息", targetMemberIds: [hostId], hostStatus: "pending", sourceKey: `plan:${planId}:step:recovery:attempt:1` });
    const execId = mkExecution({ userMessageId: qId, status: "pending", actual: null, route: "pending", planId, planStepId: stepId });
    sqlite.exec(`UPDATE plan_steps SET user_message_id=${qId} WHERE id=${stepId}`);
    await Actions.controlPlan.handler(ctx, { planId, action: "checkUnknown" });
    const detail = String(stepRow(stepId).error);
    assert(detail.includes("还没见到派发记录") && !detail.includes("已提交上游"), "2B pending 无派发记录不误报已提交");
    await assertRejects(
      () => Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true }),
      /认领未过期|仍在准备/, "2B 认领有效时禁止重发",
    );
    sqlite.exec(`UPDATE plan_steps SET lease_expires_at=${now - 1000} WHERE id=${stepId}`);
    await Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true });
    await waitFor(() => stepRow(stepId).user_message_id && stepRow(stepId).user_message_id !== qId, "2B 过期后重发");
    assert(row("SELECT status FROM message_executions WHERE id=?", execId).status === "cancelled", "2B 原登记执行作废释放预留");
    assert(userMessagesWith("恢复B指令").length === 1, "2B 只派发一次");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
  // 时点 C：无消息。认领有效禁止，过期确认后派一次。
  {
    const { planId, stepId } = mkRecovery("恢复C");
    await assertRejects(
      () => Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true }),
      /认领未过期/, "2C 无消息认领有效禁止重发",
    );
    sqlite.exec(`UPDATE plan_steps SET lease_expires_at=${now - 1000} WHERE id=${stepId}`);
    await Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true });
    await waitFor(() => stepRow(stepId).user_message_id, "2C 过期后派发");
    assert(userMessagesWith("恢复C指令").length === 1, "2C 只派发一次");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
  // 已提交上游：继续只恢复等待，不重发。
  {
    const { planId, stepId } = mkRecovery("恢复D", { leaseExpiresAt: now - 1000 });
    const qId = mkMessage({ content: "恢复D已提交消息", targetMemberIds: [hostId], hostStatus: "pending", sourceKey: `plan:${planId}:step:recovery:attempt:1` });
    mkExecution({ userMessageId: qId, status: "processing", actual: null, route: "hub", planId, planStepId: stepId });
    sqlite.query(`INSERT INTO hub_dispatches (user_message_id,session_id,member_id,hub_agent_id,hub_channel_id,hub_message_id,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(qId, sessionId, hostId, 1, 1, 9021, "pending", now, now);
    sqlite.exec(`UPDATE plan_steps SET user_message_id=${qId} WHERE id=${stepId}`);
    await Actions.controlPlan.handler(ctx, { planId, action: "resume" });
    assert(stepRow(stepId).user_message_id === qId && userMessagesWith("恢复D指令").length === 0, "2D 已提交继续不重发");
    assert(planRow(planId).status === "running", "2D 继续恢复等待");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
}

// ---- 3) 改指令二选一 ----
{
  const setup = (title) => {
    const qId = mkMessage({ content: `${title}原问题`, targetMemberIds: [hostId, otherId], hostStatus: "failed" });
    const replyId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: `${title}旧产出`, replyToId: qId });
    const planId = mkPlan({ title });
    const stepId = mkStep(planId, {
      instruction: `${title}旧指令`, memberIds: [hostId, otherId], status: "failed",
      userMessageId: qId, replyMessageIds: [replyId], failedMemberIds: [otherId], error: "部分失败",
    });
    return { planId, stepId, replyId };
  };
  {
    const { planId, stepId, replyId } = setup("保留旧成果");
    await assertRejects(
      () => Actions.updatePlan.handler(ctx, {
        planId, expectedConfigVersion: 1,
        steps: [stepDraft({ id: stepId, instruction: "保留旧成果新指令", memberIds: [hostId, otherId] })],
      }),
      /保留旧成果.*按新指令|请先选/, "3 改指令有旧产出未选处置保存被拒",
    );
    const { plan } = await Actions.updatePlan.handler(ctx, {
      planId, expectedConfigVersion: 1,
      steps: [stepDraft({ id: stepId, instruction: "保留旧成果新指令", memberIds: [hostId, otherId], outputMode: "reuse" })],
    });
    assert(stepRow(stepId).output_mode === "reuse" && JSON.parse(stepRow(stepId).reply_message_ids).includes(replyId), "3 保留选择随版本保存且旧产出保留");
    assert(JSON.parse(stepRow(stepId).failed_member_ids).join() === String(otherId), "3 保留时只补未完成成员");
    await Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: plan.configVersion });
    await waitFor(() => stepRow(stepId).user_message_id && stepRow(stepId).status === "running", "3 保留后派发");
    const sent = row("SELECT * FROM messages WHERE id=?", stepRow(stepId).user_message_id);
    assert(JSON.parse(sent.target_member_ids).join() === String(otherId), "3 保留后只派未完成成员不重叫已成功");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
  {
    const { planId, stepId } = setup("重跑全部");
    const { plan } = await Actions.updatePlan.handler(ctx, {
      planId, expectedConfigVersion: 1,
      steps: [stepDraft({ id: stepId, instruction: "重跑全部新指令", memberIds: [hostId], outputMode: "rerun" })],
    });
    assert(stepRow(stepId).output_mode === "rerun" && JSON.parse(stepRow(stepId).reply_message_ids).length === 0, "3 重跑选择随版本保存且旧产出清除");
    assert(JSON.parse(stepRow(stepId).failed_member_ids).join() === String(hostId), "3 删失败成员后选重跑仍派已成功成员执行新指令");
    await Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: plan.configVersion });
    await waitFor(() => userMessagesWith("重跑全部新指令").length === 1, "3 重跑派发");
    const sent = userMessagesWith("重跑全部新指令")[0];
    assert(JSON.parse(sent.target_member_ids).join() === String(hostId), "3 重跑按新指令派全部确认成员");
    assert(planRow(planId).status === "running", "3 重跑不直接结算完成");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
  {
    // 只换失败成员、输入未变：不要求选择，沿用免重复逻辑。
    const { planId, stepId, replyId } = setup("只换失败成员");
    await Actions.updatePlan.handler(ctx, {
      planId, expectedConfigVersion: 1,
      steps: [stepDraft({ id: stepId, instruction: "只换失败成员旧指令", memberIds: [hostId] })],
    });
    assert(JSON.parse(stepRow(stepId).reply_message_ids).includes(replyId), "3 只换失败成员不要求二选一且保留产出");
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  }
}

// ---- 4) 新旧成果只移交有效版本 ----
{
  // 移交：旧版已替代、新版有效，下一步只收到新版。
  const planId = mkPlan({ title: "移交有效版", status: "running" });
  const qId = mkMessage({ content: "移交有效版原问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const oldId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "旧答案：通过", replyToId: qId, supersededAt: now });
  const newId = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "新答案：不通过", replyToId: qId });
  mkStep(planId, { stepIndex: 1, instruction: "移交有效版第一步", status: "done", userMessageId: qId, replyMessageIds: [oldId, newId] });
  const step2 = mkStep(planId, { stepIndex: 2, instruction: "移交有效版复核", status: "pending" });
  await sync();
  await waitFor(() => stepRow(step2).user_message_id, "移交派发");
  const sent = row("SELECT * FROM messages WHERE id=?", stepRow(step2).user_message_id);
  assert(sent.content.includes("新答案：不通过") && !sent.content.includes("旧答案：通过"), "4 下一步只收到有效版本不收已替代旧答案");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });

  // 重生成补录：新版进清单、旧版剔除；末步迟到提示不说下一步。
  const plan2 = mkPlan({ title: "末步补录", status: "done" });
  const q2 = mkMessage({ content: "末步补录原问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const old2 = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "末步旧答案", replyToId: q2 });
  const exec2 = mkExecution({ userMessageId: q2, replyMessageId: old2, actual: 100, planId: plan2 });
  const step = mkStep(plan2, { stepIndex: 1, instruction: "末步补录指令", status: "done", userMessageId: q2, replyMessageIds: [old2] });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step} WHERE id=${exec2}`);
  sqlite.exec(`UPDATE messages SET superseded_at=${now} WHERE id=${old2}`);
  const posted = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "末步新答案：修正后结论", images: [],
    replyToMessageId: q2, sessionId, usageInputTokens: null, usageOutputTokens: null,
    usageTotalTokens: null, durationMs: null, reasoningText: "", toolTrace: [], executionId: exec2, revision: 1,
  });
  assert(posted.accepted === true, "4 同执行新版补录接受");
  const ids = JSON.parse(stepRow(step).reply_message_ids);
  assert(ids.includes(posted.messageId) && !ids.includes(old2), "4 成果清单只留新版剔除已替代旧版");
  const note = row("SELECT content FROM messages WHERE source_key=?", `plan-late-material:${step}:${posted.messageId}`);
  assert(note && note.content.includes("最后一步") && !note.content.includes("下一步已经发出"), "4 末步补件提示按真实状态不说下一步已发出");
  const checkpoint = await Actions.createCheckpoint.handler(ctx, {
    sessionId, title: "末步检查点", note: "", messageId: null, evidenceMessageIds: [], planId: plan2,
  });
  assert(checkpoint.checkpoint.evidenceMessageIds.includes(posted.messageId)
    && !checkpoint.checkpoint.evidenceMessageIds.includes(old2), "4 检查点证据只取有效版本");

  // 早先尝试迟到附件按执行记录归属步骤（当前消息号已换新）。
  const plan3 = mkPlan({ title: "迟到归属", status: "paused" });
  const qOld = mkMessage({ content: "迟到归属旧尝试问题", targetMemberIds: [hostId, otherId], hostStatus: "failed" });
  const qNew = mkMessage({ content: "迟到归属新尝试问题", targetMemberIds: [otherId], hostStatus: "pending" });
  const step3 = mkStep(plan3, {
    instruction: "迟到归属指令", memberIds: [hostId, otherId], status: "running",
    userMessageId: qNew, attempt: 2,
  });
  const execOld = mkExecution({ userMessageId: qOld, replyMessageId: null, actual: 100, planId: plan3, planStepId: step3 });
  const late = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "补充材料：早先尝试的附件说明", images: [],
    replyToMessageId: qOld, sessionId, usageInputTokens: null, usageOutputTokens: null,
    usageTotalTokens: null, durationMs: null, reasoningText: "", toolTrace: [], executionId: execOld, revision: 1,
  });
  assert(late.accepted === true && JSON.parse(stepRow(step3).reply_message_ids).includes(late.messageId), "4 早先尝试迟到材料按执行记录归属步骤");
  await Actions.controlPlan.handler(ctx, { planId: plan3, action: "cancel" });
}

// ---- 5) 预算统一 ----
{
  // 计划推进扣在途预留：已用 70k + 重生成在途 29.5k，上限 100k。
  const planId = mkPlan({ title: "推进扣在途", status: "running", budget: 100000, actual: 70000 });
  const regenQ = mkMessage({ content: "推进扣在途重生成问题", targetMemberIds: [otherId], hostStatus: "pending" });
  const inflight = mkExecution({ userMessageId: regenQ, memberId: otherId, status: "processing", actual: null, reserved: 29500, planId });
  const stepId = mkStep(planId, { instruction: "推进扣在途下一步", status: "pending" });
  await sync();
  await waitFor(() => stepRow(stepId).status === "failed", "推进预算拦截");
  assert(String(stepRow(stepId).error).includes("预算"), "5 推进按已用+在途预留拦截超限派发");
  assert(planRow(planId).status === "paused" && planRow(planId).pause_reason === "budget", "5 预算拦截暂停计划");
  // 在途结束释放后重试可派发（同一余额口径）。
  sqlite.exec(`UPDATE message_executions SET status='failed', settled_at=${now} WHERE id=${inflight}`);
  await Actions.controlPlan.handler(ctx, { planId, action: "retryStep", stepId, stepAttempt: stepRow(stepId).attempt ?? 0, expectedConfigVersion: planRow(planId).config_version ?? 1, rerunAll: false });
  await waitFor(() => stepRow(stepId).status === "running" && stepRow(stepId).user_message_id, "释放后重试派发");
  assert(userMessagesWith("推进扣在途下一步").length >= 1, "5 在途释放后同一步可派发");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });

  // 同消息多成员：重生成一位时另一位在途预留照常计入。
  const qId = mkMessage({ content: "同消息在途问题", targetMemberIds: [hostId, otherId], hostStatus: "replied" });
  const hostReply = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "同消息总管旧回复", replyToId: qId });
  const otherReply = mkMessage({ senderType: "member", memberId: otherId, senderName: "成员", content: "同消息成员回复", replyToId: qId });
  mkExecution({ userMessageId: qId, replyMessageId: hostReply, actual: 100 });
  mkExecution({ userMessageId: qId, memberId: otherId, replyMessageId: otherReply, actual: 100 });
  const otherInflight = mkExecution({ userMessageId: qId, memberId: otherId, status: "processing", attempt: 2, actual: null, reserved: 10000 });
  const usedRow = row(`SELECT COALESCE(SUM(COALESCE(actual_total_tokens,reserved_tokens)),0) total
    FROM message_executions WHERE session_id=? AND status='replied'`, sessionId);
  sqlite.exec(`UPDATE sessions SET cost_budget_tokens=${usedRow.total + 5000} WHERE id=${sessionId}`);
  const blocked = await Actions.regenerateReply.handler(ctx, { messageId: hostReply });
  assert(blocked.hostStatus === "failed", "5 同消息另一成员在途预留计入后重生成被预算拦截");
  assert(row("SELECT superseded_at FROM messages WHERE id=?", hostReply).superseded_at === null, "5 预算拦截恢复旧回复");
  sqlite.exec(`UPDATE message_executions SET status='failed', settled_at=${now} WHERE id=${otherInflight}`);
  const allowed = await Actions.regenerateReply.handler(ctx, { messageId: hostReply });
  assert(allowed.hostStatus === "pending", "5 在途释放后重生成可派发");
  sqlite.exec(`UPDATE sessions SET cost_budget_tokens=NULL WHERE id=${sessionId}`);

  // 并发记账只入一次：settle 先记，推进结算不再加。
  const plan2 = mkPlan({ title: "记账一次", status: "running", budget: 100000, actual: 0 });
  const q2 = mkMessage({ content: "记账一次问题", targetMemberIds: [hostId], hostStatus: "pending" });
  const step2 = mkStep(plan2, { instruction: "记账一次指令", status: "running", userMessageId: q2 });
  const exec2 = mkExecution({ userMessageId: q2, status: "processing", actual: null, reserved: 1000, planId: plan2, planStepId: step2 });
  await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "结论：记账一次完成", images: [],
    replyToMessageId: q2, sessionId, usageInputTokens: 1000, usageOutputTokens: 234,
    usageTotalTokens: 1234, durationMs: null, reasoningText: "", toolTrace: [], executionId: exec2, revision: 1,
  });
  assert(planRow(plan2).actual_tokens === 1234, "5 回复结算按执行记入计划一次");
  await sync();
  assert(stepRow(step2).status === "done" && planRow(plan2).actual_tokens === 1234, "5 推进结算不重复记账");
  assert(row("SELECT plan_counted_at FROM message_executions WHERE id=?", exec2).plan_counted_at !== null, "5 记账认领标记落库");

  // 从原执行记录定位计划：步骤消息号已换新，重生成旧尝试回复仍归原计划。
  const plan3 = mkPlan({ title: "执行定位计划", status: "paused", budget: null });
  const qOld = mkMessage({ content: "执行定位旧问题", targetMemberIds: [hostId], hostStatus: "replied" });
  const qNew = mkMessage({ content: "执行定位新问题", targetMemberIds: [otherId], hostStatus: "pending" });
  const step3 = mkStep(plan3, { instruction: "执行定位指令", memberIds: [hostId, otherId], status: "running", userMessageId: qNew, attempt: 2 });
  const replyOld = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "执行定位旧回复", replyToId: qOld });
  mkExecution({ userMessageId: qOld, replyMessageId: replyOld, actual: 100, planId: plan3, planStepId: step3 });
  await Actions.regenerateReply.handler(ctx, { messageId: replyOld });
  const latest = row("SELECT * FROM message_executions WHERE user_message_id=? AND member_id=? ORDER BY id DESC", qOld, hostId);
  assert(latest.plan_id === plan3 && latest.plan_step_id === step3, "5 重生成从原执行记录定位计划/步骤");
  await Actions.controlPlan.handler(ctx, { planId: plan3, action: "cancel" });
}

// ---- 6) 生图预算：零额度入队拦截，模拟队列结算不真实出图 ----
{
  const imageSeat = row("SELECT * FROM members WHERE provider_type IN ('openai-image','gemini-image') ORDER BY id LIMIT 1");
  assert(imageSeat, "6 存在生图座位");
  sqlite.exec(`UPDATE members SET enabled=1, connection_status='connected',
    api_key_cipher='mock-cipher', api_key_iv='mock-iv', api_key_enc_key='legacy',
    endpoint_url='https://example.invalid', api_key_endpoint_url='https://example.invalid'
    WHERE id=${imageSeat.id}`);
  const qId = mkMessage({ content: "生图预算原问题：一只猫", targetMemberIds: [imageSeat.id], hostStatus: "replied" });
  const replyId = mkMessage({ senderType: "member", memberId: imageSeat.id, senderName: imageSeat.name, content: "已生成图片", replyToId: qId });
  const jobsBefore = row("SELECT COUNT(*) c FROM image_regen_jobs WHERE message_id=?", replyId).c;
  // 会话零额度：入队前拦截，不建 job、不进付费路径。
  sqlite.exec(`UPDATE sessions SET cost_budget_tokens=0 WHERE id=${sessionId}`);
  const blocked = await Actions.regenerateImageReplyInPlace.handler(ctx, {
    messageIds: [replyId], onlyIfNotRegenerated: false, dryRun: false, idempotencyKey: "review5-zero",
  });
  assert(blocked.results[0].ok === false && blocked.results[0].detail.includes("会话预算已用尽"), "6 会话零额度生图入队前拦截");
  assert(row("SELECT COUNT(*) c FROM image_regen_jobs WHERE message_id=?", replyId).c === jobsBefore, "6 零额度不建生图任务");
  // 计划零额度：原执行归属计划预算为 0 同样拦截。
  sqlite.exec(`UPDATE sessions SET cost_budget_tokens=NULL WHERE id=${sessionId}`);
  const planId = mkPlan({ title: "生图零计划", status: "done", budget: 0, actual: 0 });
  const stepId = mkStep(planId, { instruction: "生图零计划指令", memberIds: [imageSeat.id], status: "done", userMessageId: qId, replyMessageIds: [replyId] });
  mkExecution({ userMessageId: qId, memberId: imageSeat.id, replyMessageId: replyId, actual: 100, planId, planStepId: stepId, route: "api-direct" });
  const planBlocked = await Actions.regenerateImageReplyInPlace.handler(ctx, {
    messageIds: [replyId], onlyIfNotRegenerated: false, dryRun: false, idempotencyKey: "review5-plan-zero",
  });
  assert(planBlocked.results[0].ok === false && planBlocked.results[0].detail.includes("计划预算已用尽"), "6 计划零额度生图入队前拦截");
  assert(row("SELECT COUNT(*) c FROM image_regen_jobs WHERE message_id=?", replyId).c === jobsBefore, "6 计划零额度不建生图任务");
  // dryRun 零付费模拟完整提炼路径。
  const dry = await Actions.regenerateImageReplyInPlace.handler(ctx, {
    messageIds: [replyId], onlyIfNotRegenerated: false, dryRun: true, idempotencyKey: "review5-dry",
  });
  assert(dry.results[0].skipped === true && dry.results[0].detail.includes("dryRun"), "6 dryRun 模拟不调用生图 API");
  // 预算放开后入队，mock 凭据解密失败使后台队列结算失败留痕，
  // 全程不真实出图；入队文案明示独立计费。
  sqlite.exec(`UPDATE plan_runs SET budget_tokens=NULL WHERE id=${planId}`);
  const queued = await Actions.regenerateImageReplyInPlace.handler(ctx, {
    messageIds: [replyId], onlyIfNotRegenerated: false, dryRun: false, idempotencyKey: "review5-queue",
  });
  assert(queued.results[0].ok === true && queued.results[0].detail.includes("独立计费"), "6 入队明示生图独立计费不计入 token 余额");
  await waitFor(() => row("SELECT status FROM image_regen_jobs WHERE message_id=? ORDER BY id DESC", replyId)?.status === "failed", "生图队列模拟结算");
  assert(String(row("SELECT content FROM messages WHERE id=?", replyId).content).includes("重新生成失败"), "6 模拟生成失败原因写回原消息");
  assert(row("SELECT COUNT(*) c FROM image_generation_claims WHERE anchor_message_id=?", replyId).c === 0, "6 模拟路径没有付费生图 claim");
}

// ---- 7) 保存/取消竞态 + 保存中断恢复 ----
{
  // 保存进行中另一端取消：发布被拒，取消不被覆盖。
  const planId = mkPlan({ title: "保存取消竞态", status: "awaiting_confirmation" });
  const stepId = mkStep(planId, { instruction: "保存取消旧指令", status: "draft" });
  batchHook = async () => {
    await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
  };
  await assertRejects(
    () => Actions.updatePlan.handler(ctx, {
      planId, expectedConfigVersion: 1,
      steps: [stepDraft({ id: stepId, instruction: "保存取消新指令" })],
    }),
    /保存未发布.*取消|取消决定不被/, "7 保存期间取消后发布被拒并说明",
  );
  assert(planRow(planId).status === "cancelled", "7 取消状态不被保存覆盖回待确认");
  assert(planRow(planId).saving_token === null, "7 取消清掉保存标记");
  assert(stepRow(stepId).status === "cancelled", "7 步骤保持取消不被暂存写回");
  await assertRejects(
    () => Actions.updatePlan.handler(ctx, {
      planId, expectedConfigVersion: 1,
      steps: [stepDraft({ id: stepId, instruction: "取消后再编辑" })],
    }),
    /已取消|配置已变化/, "7 取消后旧版本保存被拒",
  );

  // 保存中断（租约过期）：界面状态 savingStale，确认被拒并提示
  // 重新保存；重新编辑保存可恢复发布。
  const plan2 = mkPlan({ title: "保存中断恢复", status: "awaiting_confirmation" });
  const step2 = mkStep(plan2, { instruction: "保存中断指令", status: "draft" });
  sqlite.exec(`UPDATE plan_runs SET saving_token='save:stale', saving_lease_expires_at=${now - 1000}, saving_from_status='awaiting_confirmation' WHERE id=${plan2}`);
  const state = await Actions.getState.handler(ctx, { sessionId, beforeMessageId: null });
  const shown = state.plans.find((plan) => plan.id === plan2);
  assert(shown && shown.saving === false && shown.savingStale === true, "7 保存中断显示为中断而非一直保存中");
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId: plan2, action: "confirm", expectedConfigVersion: 1 }),
    /保存中断未发布.*重新保存/, "7 保存中断确认被拒并提示重新保存",
  );
  const { plan: recovered } = await Actions.updatePlan.handler(ctx, {
    planId: plan2, expectedConfigVersion: 1,
    steps: [stepDraft({ id: step2, instruction: "保存中断恢复指令" })],
  });
  assert(recovered.configVersion === 2 && planRow(plan2).saving_token === null, "7 重新保存发布恢复到完整版本");
  assert(stepRow(step2).instruction === "保存中断恢复指令", "7 恢复保存步骤为核对后内容");
  await Actions.controlPlan.handler(ctx, { planId: plan2, action: "cancel" });
}

// ---- 0042 迁移回填：已结算步骤执行已记账，running 步骤未记 ----
{
  const old = new Database(":memory:");
  applyMigrations(old, migrationFiles.filter((f) => f < "0042"));
  old.exec(`INSERT INTO sessions (title,created_at,updated_at) VALUES ('旧库五',${now},${now})`);
  const oldSession = old.query("SELECT id FROM sessions").get().id;
  old.exec(`INSERT INTO plan_runs (session_id,title,status,created_at,updated_at) VALUES (${oldSession},'旧计划五','running',${now},${now})`);
  const oldPlan = old.query("SELECT id FROM plan_runs").get().id;
  old.exec(`INSERT INTO plan_steps (plan_id,step_index,title,instruction,member_ids,status,created_at,updated_at) VALUES (${oldPlan},1,'完成步','做事','[1]','done',${now},${now})`);
  old.exec(`INSERT INTO plan_steps (plan_id,step_index,title,instruction,member_ids,status,created_at,updated_at) VALUES (${oldPlan},2,'在途步','做事','[1]','running',${now},${now})`);
  const doneStep = old.query("SELECT id FROM plan_steps WHERE step_index=1").get().id;
  const runningStep = old.query("SELECT id FROM plan_steps WHERE step_index=2").get().id;
  old.exec(`INSERT INTO messages (session_id,sender_type,sender_name,content,created_at) VALUES (${oldSession},'user','Wang','旧问题',${now})`);
  const oldMsg = old.query("SELECT id FROM messages").get().id;
  old.exec(`INSERT INTO message_executions (user_message_id,session_id,member_id,status,plan_id,plan_step_id,created_at,updated_at,settled_at)
    VALUES (${oldMsg},${oldSession},1,'replied',${oldPlan},${doneStep},${now},${now},${now})`);
  old.exec(`INSERT INTO message_executions (user_message_id,session_id,member_id,attempt,status,plan_id,plan_step_id,created_at,updated_at,settled_at)
    VALUES (${oldMsg},${oldSession},1,2,'replied',${oldPlan},${runningStep},${now},${now},${now})`);
  applyMigrations(old, migrationFiles.filter((f) => f >= "0042"));
  const execs = old.query("SELECT plan_step_id, plan_counted_at FROM message_executions ORDER BY id").all();
  assert(execs[0].plan_counted_at !== null, "0042 已结算步骤执行回填已记账");
  assert(execs[1].plan_counted_at === null, "0042 running 步骤执行留待推进记账不丢失");
  old.close();
}

console.log(`\n全部 ${passed} 条断言通过`);
