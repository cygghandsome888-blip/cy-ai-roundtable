// 第六轮审查 + AGENTS 式配置专项断言：零付费、不真实派发。
// 内存 SQLite 跑全部迁移，Actions handler 直调，宿主全 mock
// （spawnTask 只计数、特权通道抛错，任何真实上游调用都会暴露）。
// 运行：bun tests/check-review6.mjs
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
    if (prop === "batch") return async (stmts) => {
      // 测试 mock 顺序执行，只验证账本重算幂等/中断自愈；
      // 原子性由宿主 ctx.db.batch 事务保证（构建指令明示）。
      let r; for (const st of stmts) r = await st; return r;
    };
    const v = target[prop];
    return typeof v === "function" ? v.bind(target) : v;
  },
});
const rows = (q, ...p) => sqlite.query(q).all(...p);
const row = (q, ...p) => sqlite.query(q).get(...p);
const now = Date.now();
let spawnCount = 0;
const ctx = {
  db: () => db,
  invalidateQueries: () => undefined,
  agent: { spawnTask: async () => { spawnCount += 1; return { ok: true }; } },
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
const apiText = row("SELECT * FROM members WHERE kind='ai' AND provider_type NOT IN ('muse','user','openai-image','gemini-image') AND connection_status='connected' AND enabled=1 ORDER BY id LIMIT 1");
const apiImage = row("SELECT * FROM members WHERE kind='ai' AND provider_type IN ('openai-image','gemini-image') AND enabled=1 ORDER BY id LIMIT 1");
assert(apiText && apiImage, "种子含 API 文本座位与生图座位");
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('审查六', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='审查六'").id;
const waitFor = async (fn, msg) => {
  for (let i = 0; i < 150; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`等待超时：${msg}`);
};
const stepDraft = (over = {}) => ({
  id: null, title: "步", instruction: "做事", memberIds: [hostId], toolsEnabled: false,
  expectedOutput: "结论", modelSelections: {}, skillId: null, skillAuto: true,
  contextScope: "question", attachmentIds: [], quotes: [], outputMode: null, ...over,
});
const mkPlan = ({ title, status = "paused", budget = null, actual = 0, version = 1, pauseReason = "", baseline = 0 }) => {
  sqlite.query(`INSERT INTO plan_runs (session_id,title,goal,status,source_content,budget_tokens,actual_tokens,accounting_baseline_tokens,pause_reason,config_version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, title, "", status, "", budget, actual, baseline, pauseReason, version, now, now);
  return row("SELECT id FROM plan_runs WHERE title=?", title).id;
};
const mkStep = (planId, over = {}) => {
  const v = {
    stepIndex: 1, title: "步", instruction: "做事", memberIds: [hostId], status: "failed",
    userMessageId: null, replyMessageIds: [], failedMemberIds: [], error: null,
    attempt: 0, requestKey: null, leaseExpiresAt: null, archivedAt: null, outputMode: "",
    reusableExecutionIds: [], modelSelections: {}, ...over,
  };
  sqlite.query(`INSERT INTO plan_steps
    (plan_id,step_index,title,instruction,member_ids,status,user_message_id,reply_message_id,reply_message_ids,failed_member_ids,error,attempt,request_key,lease_expires_at,archived_at,expected_output,context_scope,output_mode,reusable_execution_ids,model_selections,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    planId, v.stepIndex, v.title, v.instruction, JSON.stringify(v.memberIds), v.status,
    v.userMessageId, v.replyMessageIds.at(-1) ?? null, JSON.stringify(v.replyMessageIds),
    JSON.stringify(v.failedMemberIds), v.error, v.attempt, v.requestKey, v.leaseExpiresAt,
    v.archivedAt, "结论", "question", v.outputMode, JSON.stringify(v.reusableExecutionIds),
    JSON.stringify(v.modelSelections), now, now,
  );
  return row("SELECT id FROM plan_steps WHERE plan_id=? AND step_index=? ORDER BY id DESC", planId, v.stepIndex).id;
};
const mkMessage = ({ senderType = "user", memberId = null, senderName = "Wang", content, targetMemberIds = [], replyToId = null, hostStatus = null, sourceKey = null, supersededAt = null }) => {
  sqlite.query(`INSERT INTO messages (session_id,sender_type,member_id,sender_name,content,target_member_ids,reply_to_id,host_status,source_key,superseded_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, senderType, memberId, senderName, content, JSON.stringify(targetMemberIds), replyToId, hostStatus, sourceKey, supersededAt, now);
  return row("SELECT id FROM messages WHERE content=? ORDER BY id DESC", content).id;
};
const mkExecution = ({ userMessageId, memberId = hostId, status = "replied", attempt = 1, reserved = 1000, actual = 1000, replyMessageId = null, planId = null, planStepId = null, route = "relay", createdAt = now }) => {
  sqlite.query(`INSERT INTO message_executions
    (user_message_id,session_id,member_id,revision,attempt,route,status,reply_message_id,reserved_tokens,actual_total_tokens,usage_estimated,plan_id,plan_step_id,created_at,updated_at,settled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    userMessageId, sessionId, memberId, 1, attempt, route, status, replyMessageId,
    reserved, actual, actual === null ? 1 : 0, planId, planStepId, createdAt, createdAt,
    status === "replied" || status === "failed" ? createdAt : null,
  );
  return row("SELECT id FROM message_executions WHERE user_message_id=? AND member_id=? ORDER BY id DESC", userMessageId, memberId).id;
};
const planRow = (id) => row("SELECT * FROM plan_runs WHERE id=?", id);
const stepRow = (id) => row("SELECT * FROM plan_steps WHERE id=?", id);
const userMessagesWith = (text) => rows("SELECT * FROM messages WHERE session_id=? AND sender_type='user' AND content LIKE ?", sessionId, `%${text}%`);
const sync = () => Actions.syncDirect.handler(ctx, {}).catch(() => undefined);

// ================= A) AGENTS 式配置 =================
{
  const globalCfg = await Actions.getAgentsConfig.handler(ctx, { memberId: null });
  assert(globalCfg.docs.length === 2, "A 全局配置返回 USER+AGENTS 两份");
  const memberCfg = await Actions.getAgentsConfig.handler(ctx, { memberId: apiText.id });
  assert(memberCfg.docs.length === 6, "A 成员配置返回六份（IDENTITY/SOUL/USER全局/AGENTS全局/AGENTS成员/MEMORY）");
  assert(memberCfg.docs.map((d) => `${d.scope}:${d.kind}`).join(",")
    === "member:identity,member:soul,global:user,global:agents,member:agents,member:memory",
    "A 标签顺序与注入顺序一致");
  await assertRejects(
    () => Actions.getAgentsConfig.handler(ctx, { memberId: otherId }),
    /Muse 成员有自己的/,
    "A Muse 成员拒绝走 AGENTS 配置",
  );
  const globalAgents = globalCfg.docs.find((d) => d.kind === "agents");
  assert(globalAgents.version === 0 && globalAgents.content.includes("结论先行"), "A 全局 AGENTS 种子含草稿规矩");
  assert(globalAgents.content.includes("全桌可见") || globalAgents.content.includes("不要说"), "A 全局 AGENTS 种子保留圆桌协作规矩");
  const userDoc = globalCfg.docs.find((d) => d.kind === "user");
  assert(userDoc.injectedTokens === 0, "A USER.md 种子只有注释模板，Wang 写之前不注入");
  const memoryDoc = memberCfg.docs.find((d) => d.kind === "memory");
  assert(memoryDoc.injectedTokens === 0 && memoryDoc.version === 0, "A MEMORY 初始为空不注入");

  // 自定义身份文档 + soulText 迁移不丢失。
  sqlite.query("UPDATE members SET identity_doc=?, identity_doc_is_default=0, soul_text=? WHERE id=?")
    .run("# 我的自定义身份\n专长：数据分析", "说话像老朋友，先给结论。", apiText.id);
  const migrated = await Actions.getAgentsConfig.handler(ctx, { memberId: apiText.id });
  assert(migrated.docs.find((d) => d.kind === "identity").content.includes("我的自定义身份"), "A 自定义身份文档整份迁入 IDENTITY");
  assert(migrated.docs.find((d) => d.kind === "soul").content.includes("说话像老朋友"), "A soulText 迁入 SOUL");

  // 保存 v1 + CAS 冲突 + 回滚 + 恢复种子 + diff 数据。
  const saved = await Actions.saveAgentsConfig.handler(ctx, {
    scope: "member", memberId: apiText.id, kind: "memory",
    content: "# MEMORY.md\n- 喜欢结论先行\n", expectedVersion: 0, append: false,
  });
  assert(saved.docs.find((d) => d.kind === "memory").version === 1, "A 保存生成 v1");
  await assertRejects(
    () => Actions.saveAgentsConfig.handler(ctx, {
      scope: "member", memberId: apiText.id, kind: "memory",
      content: "覆盖", expectedVersion: 0, append: false,
    }),
    /配置已变化/,
    "A CAS 冲突拒绝保存（另一端已改）",
  );
  const appended = await Actions.saveAgentsConfig.handler(ctx, {
    scope: "member", memberId: apiText.id, kind: "memory",
    content: "# MEMORY.md\n- 喜欢结论先行\n- 2026-12-21 追加一条\n", expectedVersion: 1, append: true,
  });
  const memoryV2 = appended.docs.find((d) => d.kind === "memory");
  assert(memoryV2.version === 2 && memoryV2.versions.some((v) => v.version === 2 && v.source === "append"), "A MEMORY 追加记为 append 来源新版本");
  const v1 = await Actions.getAgentsConfigVersion.handler(ctx, {
    scope: "member", memberId: apiText.id, kind: "memory", version: 1,
  });
  assert(v1.content.includes("喜欢结论先行") && !v1.content.includes("追加一条"), "A 历史版本内容可读供 diff");
  const rolled = await Actions.rollbackAgentsConfig.handler(ctx, {
    scope: "member", memberId: apiText.id, kind: "memory", toVersion: 1, expectedVersion: 2,
  });
  const memoryV3 = rolled.docs.find((d) => d.kind === "memory");
  assert(memoryV3.version === 3 && memoryV3.content === v1.content, "A 回滚生成新版本且内容等于目标版");
  const restored = await Actions.rollbackAgentsConfig.handler(ctx, {
    scope: "member", memberId: apiText.id, kind: "memory", toVersion: 0, expectedVersion: 3,
  });
  assert(restored.docs.find((d) => d.kind === "memory").injectedTokens === 0, "A 恢复种子后 MEMORY 回到空注入");

  // MEMORY 超限截断明示、保留尾部。
  const longMemory = `# MEMORY.md\n${"旧记忆填充。".repeat(900)}\n- 最近一条重要记忆：保留尾部\n`;
  const capped = await Actions.saveAgentsConfig.handler(ctx, {
    scope: "member", memberId: apiText.id, kind: "memory",
    content: longMemory, expectedVersion: 4, append: false,
  });
  const cappedDoc = capped.docs.find((d) => d.kind === "memory");
  assert(cappedDoc.truncated === true && cappedDoc.injectedTokens <= 1600, "A MEMORY 超 1500 token 截断并明示");
  assert(cappedDoc.estimatedTokens > cappedDoc.injectedTokens, "A MEMORY 全文估算大于注入估算");

  // 组装顺序 + 版本摘要 + 注释不注入。
  await Actions.saveAgentsConfig.handler(ctx, {
    scope: "global", memberId: null, kind: "user",
    content: "# USER.md\n<!-- 填写说明注释 -->\nWang 是学生，偏好简洁。\n",
    expectedVersion: 0, append: false,
  });
  const preview = await Actions.getContextPreview.handler(ctx, {
    sessionId, targetMemberIds: [apiText.id], content: "测试问题",
    attachmentIds: [], quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "",
    quotes: [], skillId: null, skillAuto: true,
  });
  const assembly = preview.assemblies[0];
  const text = assembly.assembledText ?? assembly.systemContext ?? "";
  const order = ["IDENTITY.md", "SOUL.md", "USER.md", "AGENTS.md（全局共用）", "AGENTS.md（成员）", "MEMORY.md"]
    .map((label) => text.indexOf(label));
  assert(order.every((pos) => pos >= 0) && order.every((pos, i) => i === 0 || pos > order[i - 1]),
    "A 注入顺序 IDENTITY→SOUL→USER→AGENTS全局→AGENTS成员→MEMORY");
  assert(assembly.agentsConfigSummary.includes("USER.md·全局 v1") && assembly.agentsConfigSummary.includes("MEMORY.md v5"),
    `A 发送预览摘要标明各文档版本（实际：${assembly.agentsConfigSummary}）`);
  assert(assembly.identityDocTokens > 0, "A 预览给出配置注入 token 估算");
  assert(!text.includes("填写说明注释"), "A HTML 注释不注入");
  assert(text.includes("超过注入上限") && text.includes("保留尾部"), "A MEMORY 截断说明与最近内容进组装");

  // 生图座位：种子 AGENTS 不进 prompt，保存 v1 后才附规矩。
  const imageBefore = await Actions.getContextPreview.handler(ctx, {
    sessionId, targetMemberIds: [apiImage.id], content: "画一只猫",
    attachmentIds: [], quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "",
    quotes: [], skillId: null, skillAuto: true,
  });
  assert(!imageBefore.assemblies[0].agentsConfigSummary, "A 生图种子 AGENTS 不进 prompt");
  await Actions.saveAgentsConfig.handler(ctx, {
    scope: "member", memberId: apiImage.id, kind: "agents",
    content: "# AGENTS.md（提示词规矩）\n画面规矩：竖版 4:5，不要文字水印。\n",
    expectedVersion: 0, append: false,
  });
  const imageAfter = await Actions.getContextPreview.handler(ctx, {
    sessionId, targetMemberIds: [apiImage.id], content: "画一只猫",
    attachmentIds: [], quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "",
    quotes: [], skillId: null, skillAuto: true,
  });
  assert(imageAfter.assemblies[0].agentsConfigSummary.includes("v1"), "A 生图保存规矩后预览标注版本");
  const imageText = imageAfter.assemblies[0].assembledText ?? "";
  assert(imageText.includes("不要文字水印"), "A 生图 prompt 附上保存的提示词规矩");

  // 成员卡自定义标记。
  const state = await Actions.getState.handler(ctx, { sessionId });
  assert(state.members.find((m) => m.id === apiText.id).agentsConfigSaved === true, "A getState 标出已自定义配置成员");
}

// ============ 1) 全员重跑旧附件只留聊天 ============
{
  const planId = mkPlan({ title: "全员重跑旧附件", status: "paused", version: 2 });
  const qOld = mkMessage({ content: "旧附件第一步旧问题", targetMemberIds: [hostId, otherId], hostStatus: "failed" });
  const replyA = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "A 旧结论", replyToId: qOld });
  const execA = mkExecution({ userMessageId: qOld, replyMessageId: replyA, planId });
  const execB = mkExecution({ userMessageId: qOld, memberId: otherId, status: "failed", actual: null, planId });
  const step1 = mkStep(planId, {
    instruction: "旧附件分析", memberIds: [hostId, otherId], status: "failed",
    userMessageId: qOld, replyMessageIds: [replyA], failedMemberIds: [otherId],
    attempt: 1, reusableExecutionIds: [execA],
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step1} WHERE id IN (${execA},${execB})`);
  const step2 = mkStep(planId, { stepIndex: 2, instruction: "旧附件下游复核", status: "pending" });
  // 改指令选全员重跑保存（确认前）。
  await Actions.updatePlan.handler(ctx, {
    planId, expectedConfigVersion: 2,
    steps: [
      stepDraft({ id: step1, title: "步", instruction: "旧附件分析（新要求）", memberIds: [hostId, otherId], outputMode: "rerun" }),
      stepDraft({ id: step2, title: "步", instruction: "旧附件下游复核", memberIds: [hostId] }),
    ],
  });
  assert(stepRow(step1).reusable_execution_ids === "[]", "1 全员重跑保存清空可复用执行名单");
  assert(JSON.parse(stepRow(step1).reply_message_ids).length === 0, "1 全员重跑保存清空旧成果清单");
  // 确认前 A 补发附件（旧执行迟到）。
  const late = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "A 补发旧附件说明", images: [],
    replyToMessageId: qOld, sessionId, usageInputTokens: null, usageOutputTokens: null,
    usageTotalTokens: null, durationMs: null, reasoningText: "", toolTrace: [],
    executionId: execA, revision: 1,
  });
  assert(late.accepted === true, "1 旧附件消息本身正常入库聊天");
  assert(!JSON.parse(stepRow(step1).reply_message_ids).includes(late.messageId), "1 旧附件不更新步骤成果");
  // 确认执行：必须 A+B 都重跑，不能只派 B 直接完成。
  const version = planRow(planId).config_version;
  await Actions.controlPlan.handler(ctx, { planId, action: "confirm", expectedConfigVersion: version });
  await waitFor(() => stepRow(step1).status === "running" && stepRow(step1).user_message_id, "全员重跑派发");
  const rerunMsg = row("SELECT * FROM messages WHERE id=?", stepRow(step1).user_message_id);
  assert(JSON.parse(rerunMsg.target_member_ids).includes(hostId)
    && JSON.parse(rerunMsg.target_member_ids).includes(otherId),
    "1 确认后 A+B 全员重跑，不只派失败成员");
  assert(stepRow(step2).user_message_id === null, "1 旧附件不触发下游");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });

  // 部分重试：保留成员补充附件正常交接。
  const plan2 = mkPlan({ title: "部分重试附件", status: "paused", version: 1 });
  const q2 = mkMessage({ content: "部分重试旧问题", targetMemberIds: [hostId, otherId], hostStatus: "failed" });
  const replyA2 = mkMessage({ senderType: "member", memberId: hostId, senderName: "Muse 总管", content: "A2 结论", replyToId: q2 });
  const execA2 = mkExecution({ userMessageId: q2, replyMessageId: replyA2, planId: plan2 });
  const stepB = mkStep(plan2, {
    instruction: "部分重试分析", memberIds: [hostId, otherId], status: "failed",
    userMessageId: q2, replyMessageIds: [replyA2], failedMemberIds: [otherId],
    attempt: 1, reusableExecutionIds: [execA2],
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${stepB} WHERE id=${execA2}`);
  const late2 = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "A2 补充附件说明", images: [],
    replyToMessageId: q2, sessionId, usageInputTokens: null, usageOutputTokens: null,
    usageTotalTokens: null, durationMs: null, reasoningText: "", toolTrace: [],
    executionId: execA2, revision: 1,
  });
  assert(JSON.parse(stepRow(stepB).reply_message_ids).includes(late2.messageId),
    "1 部分重试保留成员补充附件正常补录交接");
}

// ============ 2) 同批附件统一推进 ============
{
  const planId = mkPlan({ title: "同批附件", status: "running" });
  const q1 = mkMessage({ content: "同批第一步问题", targetMemberIds: [otherId], hostStatus: "replied" });
  const conclusion = mkMessage({ senderType: "member", memberId: otherId, senderName: "成员", content: "同批结论：主体清晰", replyToId: q1 });
  const attachMsg = mkMessage({ senderType: "member", memberId: otherId, senderName: "成员", content: "同批附件文件", replyToId: q1 });
  sqlite.query(`INSERT INTO attachments (message_id,session_id,blob_key,filename,mime_type,size_bytes,kind,origin,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(attachMsg, sessionId, "blob-same-batch", "同批图.png", "image/png", 123, "image", "hub", now);
  const exec1 = mkExecution({ userMessageId: q1, memberId: otherId, replyMessageId: conclusion, planId, route: "hub" });
  const step1 = mkStep(planId, {
    instruction: "同批分析", memberIds: [otherId], status: "running",
    userMessageId: q1, replyMessageIds: [conclusion, attachMsg], attempt: 1,
    reusableExecutionIds: [exec1],
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step1} WHERE id=${exec1}`);
  const step2 = mkStep(planId, { stepIndex: 2, instruction: "同批下游复核", memberIds: [hostId], status: "pending" });
  // 导入中标记（并发轮询识别）：推进暂缓。
  sqlite.query("INSERT INTO app_meta (key,value) VALUES (?,?)")
    .run(`hub-importing:${q1}:testtoken`, String(now + 120_000));
  await sync();
  assert(stepRow(step2).user_message_id === null && userMessagesWith("同批下游复核").length === 0,
    "2 同批导入中不提前推进下游");
  sqlite.exec(`DELETE FROM app_meta WHERE key='hub-importing:${q1}:testtoken'`);
  await sync();
  await waitFor(() => stepRow(step1).status === "done" && stepRow(step2).user_message_id, "批末统一推进");
  assert(userMessagesWith("同批下游复核").length === 1, "2 批末只触发一次下游");
  const step2Msg = row("SELECT * FROM messages WHERE id=?", stepRow(step2).user_message_id);
  assert(step2Msg.content.includes("同批结论"), "2 首次下游材料含同批结论");
  const cloned = rows("SELECT * FROM attachments WHERE message_id=?", step2Msg.id);
  assert(cloned.some((a) => a.filename === "同批图.png"), "2 首次下游携带同批附件");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });

  // 附件导入失败移交前标明缺失。
  const plan2 = mkPlan({ title: "附件缺失标注", status: "running" });
  const q2 = mkMessage({ content: "缺失第一步问题", targetMemberIds: [otherId], hostStatus: "replied" });
  const concl2 = mkMessage({ senderType: "member", memberId: otherId, senderName: "成员", content: "缺失场景结论", replyToId: q2 });
  const exec2 = mkExecution({ userMessageId: q2, memberId: otherId, replyMessageId: concl2, planId: plan2, route: "hub" });
  sqlite.query(`INSERT INTO hub_dispatches (user_message_id,session_id,member_id,hub_agent_id,hub_channel_id,hub_message_id,status,error,execution_id,attachments_synced_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(q2, sessionId, otherId, 7, 7, 7001, "done", "附件下载失败：HTTP 401", exec2, null, now, now);
  const s1 = mkStep(plan2, {
    instruction: "缺失分析", memberIds: [otherId], status: "running",
    userMessageId: q2, replyMessageIds: [concl2], attempt: 1, reusableExecutionIds: [exec2],
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${s1} WHERE id=${exec2}`);
  const s2 = mkStep(plan2, { stepIndex: 2, instruction: "缺失下游复核", memberIds: [hostId], status: "pending" });
  await sync();
  await waitFor(() => stepRow(s2).user_message_id, "缺失场景推进");
  const s2Msg = row("SELECT * FROM messages WHERE id=?", stepRow(s2).user_message_id);
  assert(s2Msg.content.includes("附件未同步成功") && s2Msg.content.includes("不要假装看过"),
    "2 附件导入失败在移交材料里标明缺失");
  await Actions.controlPlan.handler(ctx, { planId: plan2, action: "cancel" });
}

// ============ 3) 多成员部分派发 ============
{
  const planId = mkPlan({ title: "部分派发", status: "paused", pauseReason: "unknown_result", version: 3 });
  const q = mkMessage({ content: "部分派发问题", targetMemberIds: [otherId, apiText.id], hostStatus: "processing" });
  const execA = mkExecution({ userMessageId: q, memberId: otherId, status: "processing", actual: null, reserved: 5000, planId, route: "hub" });
  const execB = mkExecution({ userMessageId: q, memberId: apiText.id, status: "pending", actual: null, reserved: 7000, planId, route: "pending" });
  const step1 = mkStep(planId, {
    instruction: "部分派发分析", memberIds: [otherId, apiText.id], status: "running",
    userMessageId: q, attempt: 1, leaseExpiresAt: now - 1000,
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step1} WHERE id IN (${execA},${execB})`);
  sqlite.query(`INSERT INTO hub_dispatches (user_message_id,session_id,member_id,hub_agent_id,hub_channel_id,hub_message_id,status,execution_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(q, sessionId, otherId, 8, 8, 8001, "pending", execA, now, now);
  const binding = { stepId: step1, stepAttempt: 1, expectedConfigVersion: 3 };
  await Actions.controlPlan.handler(ctx, { planId, action: "checkUnknown", ...binding });
  const detail = String(stepRow(step1).error ?? "");
  assert(detail.includes("待核实") && detail.includes("已提交上游继续等"), "3 查询分成员说明：已提交继续等、无证据待核实");
  assert(detail.includes("只重试"), "3 查询明示确认后只重试无证据成员");
  const spawnsBefore = spawnCount;
  await Actions.controlPlan.handler(ctx, { planId, action: "resume", confirmNotSent: true, ...binding });
  assert(row("SELECT status FROM message_executions WHERE id=?", execB).status === "cancelled",
    "3 确认后只作废无证据成员旧登记（释放其预留）");
  assert(row("SELECT status FROM message_executions WHERE id=?", execA).status === "processing",
    "3 已提交成员执行不动、不重复调用");
  assert(rows("SELECT * FROM message_executions WHERE user_message_id=? AND member_id=?", q, otherId).length === 1,
    "3 已提交成员没有新执行记录");
  const newB = rows("SELECT * FROM message_executions WHERE user_message_id=? AND member_id=? ORDER BY id", q, apiText.id);
  assert(newB.length === 2 && newB[1].status !== "cancelled", `3 只为缺失成员新建补派执行（实际 ${JSON.stringify(newB.map((e) => [e.id, e.status, e.route, e.attempt]))}，成员 ${apiText.name}/${apiText.provider_type}/${apiText.connection_status}）`);
  assert(spawnCount > spawnsBefore, "3 补派走中转通知（零付费 mock 计数）");
  assert(stepRow(step1).status === "running" && stepRow(step1).attempt === 1, "3 步骤保持同一尝试 running");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
}

// ============ 4) 模型变化判定统一 ============
{
  const apiText2 = row("SELECT * FROM members WHERE kind='ai' AND provider_type NOT IN ('muse','user','openai-image','gemini-image') AND enabled=1 AND id<>? ORDER BY id LIMIT 1", apiText.id);
  const optionsA = JSON.parse(apiText.model_options || "[]").filter((o) => o.enabled !== false);
  assert(apiText2 && optionsA.length >= 2, `4 有两位已接入 API 文本成员且成功成员有多个模型可选（apiText=${apiText.name} options=${optionsA.length} apiText2=${apiText2?.name}）`);
  const modelA = optionsA[0].modelName;
  const modelA2 = optionsA[1].modelName;
  const planId = mkPlan({ title: "模型判定", status: "paused", version: 1 });
  const q = mkMessage({ content: "模型判定旧问题", targetMemberIds: [apiText.id, apiText2.id], hostStatus: "failed" });
  const replyA = mkMessage({ senderType: "member", memberId: apiText.id, senderName: apiText.name, content: "模型判定 A 结论", replyToId: q });
  const execA = mkExecution({ userMessageId: q, memberId: apiText.id, replyMessageId: replyA, planId });
  const step1 = mkStep(planId, {
    instruction: "模型判定分析", memberIds: [apiText.id, apiText2.id], status: "failed",
    userMessageId: q, replyMessageIds: [replyA], failedMemberIds: [apiText2.id], attempt: 1,
    reusableExecutionIds: [execA],
    modelSelections: { [apiText.id]: modelA, [apiText2.id]: "model-b" },
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step1} WHERE id=${execA}`);
  // 只移除带模型配置的失败成员：直接保存，不要求二选一。
  await Actions.updatePlan.handler(ctx, {
    planId, expectedConfigVersion: 1,
    steps: [stepDraft({
      id: step1, instruction: "模型判定分析", memberIds: [apiText.id],
      modelSelections: { [apiText.id]: modelA }, outputMode: null,
    })],
  });
  assert(planRow(planId).status === "awaiting_confirmation", "4 只移除失败成员可直接保存");
  // 改成功成员模型：仍要求二选一，错误带结构化步骤 ID。
  const plan2 = mkPlan({ title: "模型判定二", status: "paused", version: 1 });
  const q2 = mkMessage({ content: "模型判定二旧问题", targetMemberIds: [apiText.id, apiText2.id], hostStatus: "failed" });
  const replyA2 = mkMessage({ senderType: "member", memberId: apiText.id, senderName: apiText.name, content: "模型判定二 A 结论", replyToId: q2 });
  const execA2 = mkExecution({ userMessageId: q2, memberId: apiText.id, replyMessageId: replyA2, planId: plan2 });
  const stepB = mkStep(plan2, {
    instruction: "模型判定二分析", memberIds: [apiText.id, apiText2.id], status: "failed",
    userMessageId: q2, replyMessageIds: [replyA2], failedMemberIds: [apiText2.id], attempt: 1,
    reusableExecutionIds: [execA2],
    modelSelections: { [apiText.id]: modelA, [apiText2.id]: "model-b" },
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${stepB} WHERE id=${execA2}`);
  await assertRejects(
    () => Actions.updatePlan.handler(ctx, {
      planId: plan2, expectedConfigVersion: 1,
      steps: [stepDraft({
        id: stepB, instruction: "模型判定二分析", memberIds: [apiText.id, apiText2.id],
        modelSelections: { [apiText.id]: modelA2, [apiText2.id]: "model-b" }, outputMode: null,
      })],
    }),
    new RegExp(`OUTPUT_CHOICE_REQUIRED:${stepB}:1`),
    "4 改成功成员模型要求二选一且错误带步骤 ID",
  );
}

// ============ 5) 记账事务/账本对账 ============
{
  // 0043 基线回填语义：actual=基线+账本，重复对账不双记。
  const planId = mkPlan({ title: "记账对账", status: "running", budget: 100000, actual: 0, baseline: 2000 });
  const q = mkMessage({ content: "记账问题", targetMemberIds: [hostId], hostStatus: "pending" });
  const exec1 = mkExecution({ userMessageId: q, status: "processing", actual: null, reserved: 3000, planId });
  const step1 = mkStep(planId, {
    instruction: "记账步", memberIds: [hostId], status: "running", userMessageId: q, attempt: 1,
  });
  sqlite.exec(`UPDATE message_executions SET plan_step_id=${step1} WHERE id=${exec1}`);
  // 成员回复结算（终态+入账标记+计划累计同 batch）。
  const posted = await Actions.postMemberMessage.handler(ctx, {
    memberId: hostId, content: "记账结论", images: [], replyToMessageId: q, sessionId,
    usageInputTokens: 1000, usageOutputTokens: 500, usageTotalTokens: 1500,
    durationMs: null, reasoningText: "", toolTrace: [], executionId: exec1, revision: 1,
  });
  assert(posted.accepted === true, "5 回复结算接受");
  assert(planRow(planId).actual_tokens === 3500, "5 计划累计=基线2000+账本1500");
  assert(row("SELECT plan_counted_at FROM message_executions WHERE id=?", exec1).plan_counted_at !== null,
    "5 入账标记与终态同批落库");
  // 重复推进/对账不双记。
  await sync();
  await sync();
  assert(planRow(planId).actual_tokens === 3500, "5 重复对账同一笔只计一次");
  // 结算中断自愈：终态已落、累计被改坏，下一次推进按账本重算。
  sqlite.exec(`UPDATE plan_runs SET actual_tokens=999999 WHERE id=${planId}`);
  sqlite.exec(`UPDATE plan_steps SET status='running' WHERE id=${step1}`);
  sqlite.exec(`UPDATE plan_runs SET status='running' WHERE id=${planId}`);
  await sync();
  await waitFor(() => planRow(planId).actual_tokens === 3500, "账本重算自愈");
  assert(true, "5 结算中断后按执行明细账本重算自愈");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" }).catch(() => undefined);
}

// ============ 6) 重试绑定步骤版本 ============
{
  const planId = mkPlan({ title: "重试绑定", status: "paused", version: 5 });
  const step1 = mkStep(planId, { instruction: "绑定第一步", status: "done", attempt: 1 });
  const step2 = mkStep(planId, { stepIndex: 2, instruction: "绑定第二步", status: "failed", attempt: 2 });
  // Mac 旧确认（step1/attempt1/v5）作用到 step2：拒绝且 step2 不动。
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, {
      planId, action: "retryStep", stepId: step1, stepAttempt: 1, expectedConfigVersion: 5,
    }),
    /失败步骤已在另一端变化|旧确认已作废/,
    "6 旧步骤绑定重试被拒",
  );
  assert(stepRow(step2).status === "failed" && stepRow(step2).user_message_id === null,
    "6 新失败步骤不被旧确认重跑");
  // 缺绑定拒绝。
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, { planId, action: "retryStep", stepId: step2 }),
    /重试必须绑定/,
    "6 缺 stepAttempt/version 拒绝重试",
  );
  // 版本不符拒绝。
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, {
      planId, action: "retryStep", stepId: step2, stepAttempt: 2, expectedConfigVersion: 4,
    }),
    /计划配置已变化/,
    "6 配置版本不符拒绝重试",
  );
  // 保存中拒绝。
  sqlite.exec(`UPDATE plan_runs SET saving_token='tok', saving_lease_expires_at=${now + 60000} WHERE id=${planId}`);
  await assertRejects(
    () => Actions.controlPlan.handler(ctx, {
      planId, action: "retryStep", stepId: step2, stepAttempt: 2, expectedConfigVersion: 5,
    }),
    /保存中/,
    "6 保存中拒绝重试",
  );
  sqlite.exec(`UPDATE plan_runs SET saving_token=NULL, saving_lease_expires_at=NULL WHERE id=${planId}`);
  // 最新绑定可正常重试。
  await Actions.controlPlan.handler(ctx, {
    planId, action: "retryStep", stepId: step2, stepAttempt: 2, expectedConfigVersion: 5,
  });
  await waitFor(() => stepRow(step2).status === "running" && stepRow(step2).user_message_id, "绑定重试派发");
  assert(true, "6 最新绑定重试正常派发");
  await Actions.controlPlan.handler(ctx, { planId, action: "cancel" });
}

console.log(`\ncheck-review6: ${passed} 条断言全部通过（零付费）`);
