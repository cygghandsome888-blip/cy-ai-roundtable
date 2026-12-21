// 专项断言（非观察型）：2026-12-20 四个残余点。
// 零付费、不真实派发、不真实 POST Hub：内存 SQLite 跑全部
// 迁移，Actions handler 直调，宿主（spawnTask/Hub HTTP）全 mock。
// 运行：bun tests/check-residuals.mjs
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions.ts";
import { MediaInflightRegistry, enforceLruBudget } from "../client/src/mediaCache.ts";
import {
  clearSubmittedDraft,
  clearSubmittedQuotes,
  createSubmitGuard,
} from "../client/src/planSubmit.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};
const assertRejects = async (fn, pattern, msg) => {
  try {
    await fn();
  } catch (error) {
    assert(pattern.test(error instanceof Error ? error.message : String(error)), `${msg}（实际：${error?.message}）`);
    return;
  }
  throw new Error(`断言失败：${msg}（没有抛错）`);
};

// ---------- 内存 DB + 全部迁移 ----------
const sqlite = new Database(":memory:");
const migrationFiles = readdirSync(new URL("../drizzle", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort();
for (const file of migrationFiles) {
  const sqlText = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
  for (const stmt of sqlText.split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt);
  }
}
const rawDb = drizzle(sqlite);
// bun-sqlite 的 drizzle 没有 batch；测试垫片顺序执行（原子性不在本轮断言范围）。
const db = new Proxy(rawDb, {
  get(target, prop) {
    if (prop === "batch") {
      return async (stmts) => {
        let result;
        for (const stmt of stmts) result = await stmt;
        return result;
      };
    }
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const rows = (sqlText, ...params) => sqlite.query(sqlText).all(...params);
const row = (sqlText, ...params) => sqlite.query(sqlText).get(...params);
const now = Date.now();

// ---------- mock Hub ----------
const hub = {
  interactions: new Map(), // id -> item
  respondPosts: new Map(), // interactionId -> count
  respondBehavior: "ok", // ok | timeout-after-process | reject400
  getBehavior: "ok", // ok | fail500
};
const postsFor = (id) => hub.respondPosts.get(id) ?? 0;
async function mockPrivileged(_descriptor, args) {
  const url = String(args?.url ?? "");
  const method = args?.method ?? "GET";
  if (url.includes("/api/auth/login")) {
    return { status: 200, bodyText: JSON.stringify({ data: { access_token: "mock-jwt" } }) };
  }
  if (method === "GET" && url.includes("/api/interactions")) {
    if (hub.getBehavior === "fail500") {
      return { status: 500, bodyText: JSON.stringify({ detail: "mock get failure" }) };
    }
    return {
      status: 200,
      bodyText: JSON.stringify({ data: { items: [...hub.interactions.values()] } }),
    };
  }
  const respondMatch = url.match(/\/api\/interactions\/(\d+)\/respond/);
  if (method === "POST" && respondMatch) {
    const id = Number(respondMatch[1]);
    hub.respondPosts.set(id, postsFor(id) + 1);
    const body = JSON.parse(args.bodyJson ?? "{}");
    if (hub.respondBehavior === "reject400") {
      return { status: 400, bodyText: JSON.stringify({ detail: "mock definite reject" }) };
    }
    const item = hub.interactions.get(id);
    if (item) item.status = body.action === "approve" ? "approved" : "rejected";
    if (hub.respondBehavior === "timeout-after-process") {
      // Hub 已处理，但响应没回来：客户端只看到通道失败。
      throw new Error("mock socket timeout");
    }
    return { status: 200, bodyText: JSON.stringify({ data: { ok: true } }) };
  }
  throw new Error(`mock 未覆盖的特权调用：${method} ${url}`);
}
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
  executePrivileged: mockPrivileged,
  spaceDir: "/tmp",
};

// 种子成员（loadMembers/ensureSeed），取总管座位作计划执行者：
// 总管路线只进队列 + mock spawnTask，不真实派发。
await Actions.createApproval.handler(ctx, { title: "种子", detail: "", memberId: null });
const host = row("SELECT id FROM members WHERE is_host = 1");
assert(host?.id > 0, "种子总管座位存在");
const hostId = host.id;

// Hub 配置：jwt 未过期，hubCall 不走登录/解密。
sqlite.exec(
  `INSERT INTO hub_config (id, base_url, username, password_cipher, password_iv, enc_key, jwt, jwt_expires_at, updated_at)
   VALUES (1, 'https://hub.test', 'admin', 'x', 'x', 'x', 'mock-jwt', ${now + 3600_000}, ${now})`,
);

// ================= 1) addBudget 不跳过中间失败步 =================
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('计划测试', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='计划测试'").id;
const mkPlan = (title, status, budget = 100000, actual = 90000) => {
  sqlite.exec(
    `INSERT INTO plan_runs (session_id, title, goal, status, source_content, budget_tokens, actual_tokens, accounting_baseline_tokens, created_at, updated_at)
     VALUES (${sessionId}, '${title}', '', '${status}', '', ${budget}, ${actual}, ${actual}, ${now}, ${now})`,
  );
  return row("SELECT id FROM plan_runs WHERE title=?", title).id;
};
const mkStep = (planId, idx, status, instruction) => {
  sqlite.exec(
    `INSERT INTO plan_steps (plan_id, step_index, title, instruction, member_ids, status, error, created_at, updated_at)
     VALUES (${planId}, ${idx}, '第${idx}步', '${instruction}', '[${hostId}]', '${status}', ${status === "failed" ? "'预算不足'" : "NULL"}, ${now}, ${now})`,
  );
  return row("SELECT id FROM plan_steps WHERE plan_id=? AND step_index=?", planId, idx).id;
};
const stepRow = (id) => row("SELECT * FROM plan_steps WHERE id=?", id);
const planRow = (id) => row("SELECT * FROM plan_runs WHERE id=?", id);
const userMsgsWith = (text) =>
  rows("SELECT id, content FROM messages WHERE session_id=? AND sender_type='user' AND content LIKE ?", sessionId, `%${text}%`);
const waitFor = async (fn, msg) => {
  for (let i = 0; i < 100; i += 1) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待超时：${msg}`);
};
const simulateReply = async (stepId) => {
  // 后台推进可能与 controlPlan 的推进并发认领步骤，等派发写回。
  await waitFor(() => stepRow(stepId).user_message_id && row("SELECT id FROM message_executions WHERE user_message_id=?", stepRow(stepId).user_message_id), `步骤 ${stepId} 派发写回`);
  const step = stepRow(stepId);
  assert(step.user_message_id, `步骤 ${stepId} 已派发有 userMessageId`);
  sqlite.exec(
    `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, target_member_ids, reply_to_id, created_at)
     VALUES (${sessionId}, 'member', ${hostId}, 'Muse 总管', 'mock 回复', '[]', ${step.user_message_id}, ${now})`,
  );
  sqlite.exec(
    `UPDATE message_executions SET status='replied', actual_total_tokens=100 WHERE user_message_id=${step.user_message_id}`,
  );
};

// 3 步计划：第1步 done，第2步预算 failed，第3步 pending，计划 paused。
const plan1 = mkPlan("计划一", "paused");
const p1s1 = mkStep(plan1, 1, "done", "指令一");
const p1s2 = mkStep(plan1, 2, "failed", "指令二");
const p1s3 = mkStep(plan1, 3, "pending", "指令三");
await Actions.controlPlan.handler(ctx, { planId: plan1, action: "addBudget", stepId: null, addTokens: 100000, expectedConfigVersion: planRow(plan1).config_version });
assert(planRow(plan1).status === "paused", "addBudget 只加额度不自动执行（审查07）");
await Actions.controlPlan.handler(ctx, { planId: plan1, action: "resume", stepId: null, addTokens: 1000 });
assert(stepRow(p1s2).status === "running", "resume 后先重派第2步（running）");
assert(stepRow(p1s3).status === "pending", "第3步没有被先发（仍 pending）");
assert(userMsgsWith("指令二").length === 1, "第2步指令只发了一条");
assert(userMsgsWith("指令三").length === 0, "第3步指令尚未发出");
await simulateReply(p1s2);
await Actions.controlPlan.handler(ctx, { planId: plan1, action: "addBudget", stepId: null, addTokens: 1000, expectedConfigVersion: planRow(plan1).config_version });
await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
assert(stepRow(p1s2).status === "done", "第2步回复后 done");
assert(stepRow(p1s3).status === "running", "之后才派第3步");
await simulateReply(p1s3);
await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
await waitFor(() => planRow(plan1).status === "done", "计划一完成");
assert(stepRow(p1s3).status === "done", "第3步 done");
assert(planRow(plan1).status === "done", "全部完成后计划 done、不暂停");
assert(rows("SELECT id FROM checkpoints WHERE plan_id=?", plan1).length === 1, "自动检查点只有一条");

// 顺序门直测：running 计划中间步 failed、后面 pending，推进不得跳步。
const plan2 = mkPlan("计划二", "running");
const p2s1 = mkStep(plan2, 1, "failed", "门指令一");
const p2s2 = mkStep(plan2, 2, "pending", "门指令二");
await Actions.controlPlan.handler(ctx, { planId: plan2, action: "addBudget", stepId: null, addTokens: 1000, expectedConfigVersion: planRow(plan2).config_version });
await Actions.syncDirect.handler(ctx, {}).catch(() => undefined);
assert(planRow(plan2).status === "paused", "中间步 failed 时计划落回 paused");
assert(stepRow(p2s2).status === "pending" && userMsgsWith("门指令二").length === 0, "后面的 pending 没被跳步先发");
await Actions.controlPlan.handler(ctx, { planId: plan2, action: "addBudget", stepId: null, addTokens: 100000, expectedConfigVersion: planRow(plan2).config_version });
assert(stepRow(p2s1).status === "failed", "addBudget 不自动重置失败步");
await Actions.controlPlan.handler(ctx, { planId: plan2, action: "resume", stepId: null, addTokens: 1000 });
assert(stepRow(p2s1).status === "running" && userMsgsWith("门指令一").length === 1, "paused 后 resume 重置并先派失败步");

// retryStep 跳步拒绝。
const plan3 = mkPlan("计划三", "paused");
mkStep(plan3, 1, "failed", "重试一");
const p3s2 = mkStep(plan3, 2, "failed", "重试二");
await assertRejects(
  () => Actions.controlPlan.handler(ctx, { planId: plan3, action: "retryStep", stepId: p3s2, stepAttempt: stepRow(p3s2).attempt ?? 0, expectedConfigVersion: planRow(plan3).config_version ?? 1, addTokens: 1000 }),
  /请先重试第 1 步/,
  "retryStep 跳过中间失败步被拒绝",
);

// ================= 4) 审批端到端幂等（对账，不盲发） =================
const mkApproval = (hubId, status = "pending", sync = "none", decisionId = null) => {
  sqlite.exec(
    `INSERT INTO approvals (title, detail, hub_interaction_id, status, decision_id, decision_sync_status, relay_status, created_at, updated_at)
     VALUES ('审批${hubId}', '', ${hubId}, '${status}', ${decisionId ? `'${decisionId}'` : "NULL"}, '${sync}', 'none', ${now}, ${now})`,
  );
  return row("SELECT id FROM approvals WHERE hub_interaction_id=?", hubId).id;
};
const hubItem = (id, status) =>
  hub.interactions.set(id, {
    id, agent_id: 1, kind: "approval", title: `审批${id}`, description: "",
    status, decision_note: null, created_at: new Date(now).toISOString(),
  });
const approvalRow = (id) => row("SELECT * FROM approvals WHERE id=?", id);

// A. 超时（Hub 已处理、响应丢失）→ unknown；重试只对账、不再 POST。
hubItem(101, "pending");
const apA = mkApproval(101);
hub.respondBehavior = "timeout-after-process";
await assertRejects(
  () => Actions.decideApproval.handler(ctx, { id: apA, decision: "approved", note: "" }),
  /结果未知/,
  "超时后 decide 明确报结果未知",
);
assert(approvalRow(apA).decision_sync_status === "unknown", "超时落 unknown 待对账（不标 failed）");
assert(postsFor(101) === 1, "超时场景只 POST 了一次");
hub.respondBehavior = "ok";
const retryA = await Actions.retryApprovalDecisionSync.handler(ctx, { id: apA });
assert(retryA.approval.decisionSyncStatus === "synced", "重试对账后 synced");
assert(postsFor(101) === 1, "对账发现 Hub 已处理，重试没有第二次 POST");

// B. 明确 400 拒绝 → failed；Hub 仍 pending，重试对账后才 POST。
hubItem(102, "pending");
const apB = mkApproval(102);
hub.respondBehavior = "reject400";
await assertRejects(
  () => Actions.decideApproval.handler(ctx, { id: apB, decision: "approved", note: "" }),
  /同步 Hub 失败/,
  "明确拒绝报同步失败",
);
assert(approvalRow(apB).decision_sync_status === "failed", "明确 4xx 落 failed");
hub.respondBehavior = "ok";
const retryB = await Actions.retryApprovalDecisionSync.handler(ctx, { id: apB });
assert(retryB.approval.decisionSyncStatus === "synced", "对账 pending 后重发成功 synced");
assert(postsFor(102) === 2, "Hub 未处理时重试才发出第二次 POST（有效决定仍一次）");
assert(hub.interactions.get(102).status === "approved", "Hub 侧最终 approved");

// C. 冲突：本地 approved、Hub 已 rejected → 不发、保持 unknown。
hubItem(103, "rejected");
const apC = mkApproval(103, "approved", "unknown", "approval:103:test");
await assertRejects(
  () => Actions.retryApprovalDecisionSync.handler(ctx, { id: apC }),
  /没有重发/,
  "冲突时明确不重发",
);
assert(postsFor(103) === 0, "冲突场景零 POST");
assert(approvalRow(apC).decision_sync_status === "unknown", "冲突保持 unknown 待人工确认");

// D. 查不到 → 不发。
const apD = mkApproval(9999, "approved", "unknown", "approval:9999:test");
await assertRejects(
  () => Actions.retryApprovalDecisionSync.handler(ctx, { id: apD }),
  /查不到/,
  "Hub 查不到时不盲发",
);
assert(postsFor(9999) === 0, "查不到场景零 POST");

// E. 对账 GET 本身失败 → 不发、状态恢复 unknown。
hubItem(104, "pending");
const apE = mkApproval(104, "approved", "unknown", "approval:104:test");
hub.getBehavior = "fail500";
await assertRejects(
  () => Actions.retryApprovalDecisionSync.handler(ctx, { id: apE }),
  /对账没成功/,
  "对账失败暂停重发",
);
assert(postsFor(104) === 0, "对账失败场景零 POST");
assert(approvalRow(apE).decision_sync_status === "unknown", "对账失败后状态恢复 unknown（不卡 syncing）");
hub.getBehavior = "ok";

// ================= 2) 媒体取消重开 + 卸载淘汰 =================
{
  const registry = new MediaInflightRegistry();
  const listener1 = () => undefined;
  const controller1 = new AbortController();
  let factory1Calls = 0;
  const promise1 = new Promise((_resolve, reject) => {
    factory1Calls += 1;
    controller1.signal.addEventListener("abort", () => {
      const err = new Error("AbortError");
      err.name = "AbortError";
      // 模拟分块取字节：abort 后才以 AbortError 结束。
      setTimeout(() => reject(err), 5);
    });
  });
  registry.register(7, { promise: promise1, listeners: new Set([listener1]), controller: controller1 });
  assert(registry.get(7)?.promise === promise1, "在途请求可被订阅者复用");
  registry.release(7, listener1); // 最后一个订阅者离开（卸载）
  assert(registry.get(7) === undefined, "abort 时同步删 entry，重开不复用旧 Promise");
  // 立即重开：新建请求并成功，不卡 loading。
  const listener2 = () => undefined;
  let resolve2;
  const promise2 = new Promise((resolve) => { resolve2 = resolve; });
  registry.register(7, { promise: promise2, listeners: new Set([listener2]), controller: new AbortController() });
  await promise1.catch(() => undefined); // 旧请求随后以 AbortError 结束
  assert(registry.get(7)?.promise === promise2, "旧请求 settle 不误删重开的新 entry");
  resolve2("blob:reopened");
  assert((await promise2) === "blob:reopened", "取消后立即重开重新加载成功");
  assert(factory1Calls === 1, "旧工厂只跑了一次");
}
{
  // 卸载释放活跃标记后 enforce：超项数淘汰最旧非活跃项；
  // 活跃项受保护，释放后下一次 enforce 立即淘汰。
  const lru = new Map([[1, true], [2, true], [3, true], [4, true], [5, true]]);
  const active = new Map([[1, 1], [5, 1]]);
  const dropped = [];
  const enforce = () =>
    enforceLruBudget({
      lru, active, totalBytes: () => 0, maxBytes: 96 * 1024 * 1024,
      maxItems: 4, keepId: -1, drop: (id) => { dropped.push(id); lru.delete(id); },
    });
  enforce();
  assert(dropped.join() === "2", "超预算时淘汰最旧非活跃项（活跃的 1 受保护）");
  active.delete(1); // 组件卸载释放活跃标记
  lru.set(6, true);
  enforce();
  assert(dropped.join() === "2,1", "卸载释放后 enforce 立即淘汰原活跃项");
  assert(lru.size === 4 && lru.has(5) && lru.has(6), "淘汰后回到预算内且保留新项");
}

// ================= 3) 计划防重复提交 + 快照清理 =================
{
  const guard = createSubmitGuard();
  assert(guard.tryAcquire() === true, "第一次提交占位成功");
  assert(guard.tryAcquire() === false, "连按第二次被同步守卫挡下（只建一个计划）");
  guard.release();
  assert(guard.tryAcquire() === true, "请求结束后可再次提交");
  guard.release();
}
{
  // 请求期间新加的同会话引用在成功后保留。
  const keyOf = (q) => `${q.messageId}:${q.excerpt}`;
  const newQuote = { sessionId: 1, messageId: 9, excerpt: "新引用" };
  assert(
    clearSubmittedQuotes([newQuote], 1, [], keyOf).length === 1,
    "快照为空时新加引用不被清",
  );
  const oldQuote = { sessionId: 1, messageId: 3, excerpt: "旧引用" };
  const otherSession = { sessionId: 2, messageId: 3, excerpt: "旧引用" };
  const kept = clearSubmittedQuotes([oldQuote, newQuote, otherSession], 1, [oldQuote], keyOf);
  assert(kept.length === 2 && kept.includes(newQuote) && kept.includes(otherSession), "只清快照引用，新引用与其它会话保留");
  // 草稿：相同清空；续写保留新输入；改成别的内容原样保留。
  assert(clearSubmittedDraft({ 1: "做计划" }, 1, "做计划")[1] === "", "草稿与快照相同则清空");
  assert(clearSubmittedDraft({ 1: "做计划\n补充一句" }, 1, "做计划")[1] === "补充一句", "等待期间续写的新输入保留");
  assert(clearSubmittedDraft({ 1: "完全改了" }, 1, "做计划")[1] === "完全改了", "草稿已改成别的内容不被清");
}

console.log(`\n全部 ${passed} 条断言通过`);
