// 专项断言：同一轮多条消息不折成旧版本（2026-12-20 实证）。
// 零付费、不真实派发、不真实 POST Hub：内存 SQLite 跑全部迁移，
// Actions handler 直调，Hub HTTP 全 mock（只 GET 频道消息/媒体）。
// 运行：bun tests/check-followups.mjs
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

const sqlite = new Database(":memory:");
for (const file of readdirSync(new URL("../drizzle", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  const sqlText = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
  for (const stmt of sqlText.split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt);
  }
}
const rawDb = drizzle(sqlite);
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
const run = (sqlText, ...params) => sqlite.query(sqlText).run(...params);
const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();
const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

// ---------- mock Hub：频道消息按 channelId 分桶，媒体给小 PNG ----------
const channels = new Map(); // channelId -> HubMessage[]
let hubPosts = 0;
async function mockPrivileged(_descriptor, args) {
  const url = String(args?.url ?? "");
  const method = args?.method ?? "GET";
  if (method !== "GET") hubPosts += 1;
  const mediaMatch = url.match(/\/api\/media\/([A-Za-z0-9._-]+)/);
  if (mediaMatch) {
    return { status: 200, contentType: "image/png", bodyText: "", bodyBase64: TINY_PNG };
  }
  const msgMatch = url.match(/\/api\/channels\/(\d+)\/messages/);
  if (msgMatch) {
    const items = channels.get(Number(msgMatch[1])) ?? [];
    const after = Number(new URL(url).searchParams.get("after_id") ?? 0);
    const page = after > 0 ? items.filter((item) => item.id > after) : items;
    return {
      status: 200,
      bodyText: JSON.stringify({ data: { items: page.slice(0, 100) } }),
    };
  }
  if (url.includes("/api/agents")) {
    return { status: 200, bodyText: JSON.stringify({ data: { items: [] } }) };
  }
  if (url.includes("/api/channels")) {
    return { status: 200, bodyText: JSON.stringify({ data: { items: [] } }) };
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

await Actions.createApproval.handler(ctx, { title: "种子", detail: "", memberId: null });
const member = row("SELECT * FROM members WHERE name LIKE '%执行一号%'");
assert(member, "种子执行一号座位存在");
run("UPDATE members SET hub_agent_id = 7 WHERE id = ?", member.id);
run("INSERT INTO sessions (title, created_at, updated_at) VALUES ('跟随测试', ?, ?)", now, now);
const sessionId = row("SELECT id FROM sessions ORDER BY id DESC").id;
// Hub 配置：jwt 未过期免登录，last_sync_at 近期免 console 同步。
run(
  `INSERT INTO hub_config (id, base_url, username, password_cipher, jwt, jwt_expires_at, general_channel_id, last_sync_at, updated_at)
   VALUES (1, 'https://hub.example', 'admin', 'dummy', 'mock-jwt', ?, 55, ?, ?)`,
  now + 3600_000, now, now,
);
// 隔离 syncHub 内的节流自愈，存量恢复单独用 action 断言。
run("INSERT INTO app_meta (key, value) VALUES ('hub_followup_repair_at', ?)", String(now));

let execSeq = 0;
function seedQuestion({ content, revision = 1, hostStatus = "processing" }) {
  run(
    `INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, host_status, revision, created_at)
     VALUES (?, 'user', 'Wang', ?, ?, ?, ?, ?)`,
    sessionId, content, JSON.stringify([member.id]), hostStatus, revision, now - 120_000,
  );
  return row("SELECT id FROM messages ORDER BY id DESC").id;
}
function seedExecution(questionId, { revision = 1, attempt = 1, status = "processing" } = {}) {
  execSeq += 1;
  run(
    `INSERT INTO message_executions (user_message_id, session_id, member_id, revision, attempt, route, status, source_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'hub', ?, ?, ?, ?)`,
    questionId, sessionId, member.id, revision, attempt, status,
    `exec:test:${execSeq}`, now - 120_000, now - 120_000,
  );
  return row("SELECT id FROM message_executions ORDER BY id DESC").id;
}
function seedDispatch(questionId, executionId, { channelId, hubMessageId, status = "pending", revision = 1, hubReplyMessageId = null, error = null }) {
  run(
    `INSERT INTO hub_dispatches (user_message_id, session_id, member_id, hub_agent_id, hub_channel_id, hub_message_id, status, error, execution_id, message_revision, hub_reply_message_id, created_at, updated_at)
     VALUES (?, ?, ?, 7, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    questionId, sessionId, member.id, channelId, hubMessageId, status, error,
    executionId, revision, hubReplyMessageId, now - 120_000, now - 120_000,
  );
  return row("SELECT id FROM hub_dispatches ORDER BY id DESC").id;
}
const agentItem = (id, content, msAgo, attachments) => ({
  id,
  sender_type: "agent",
  sender_id: 7,
  sender_name: "executor",
  content,
  created_at: iso(msAgo),
  meta: attachments ? { attachments } : {},
});
const memberReplies = (questionId) =>
  rows(
    "SELECT * FROM messages WHERE reply_to_id = ? AND sender_type = 'member' ORDER BY id",
    questionId,
  );

// ---------- 场景 A：同轮文字+附件+文字+附件全正常显示 ----------
const qA = seedQuestion({ content: "@执行一号 你觉得呢？可以再生成一版吗" });
const execA = seedExecution(qA);
seedDispatch(qA, execA, { channelId: 55, hubMessageId: 100 });
channels.set(55, [
  agentItem(101, "我赞成这个判断。先把关键帧发出来。", 90_000),
  agentItem(102, "", 80_000, [{ file_id: "kf1", filename: "keyframe-1.png", mime: "image/png" }]),
  agentItem(103, "再回答 6 个问题：1. 模型是……", 70_000),
  agentItem(104, "", 60_000, [{ file_id: "kf2", filename: "keyframe-2.png", mime: "image/png" }]),
]);
await Actions.syncHub.handler(ctx, { console: false });
const repliesA = memberReplies(qA);
assert(repliesA.length === 4, `同轮四条全入库（实际 ${repliesA.length}）`);
assert(repliesA.every((r) => r.superseded_at === null), "同轮后续不打 superseded/旧版本");
assert(repliesA[1].content.includes("见附件") && repliesA[3].content.includes("见附件"), "附件消息正文占位正常");
const attsA = rows(
  "SELECT * FROM attachments WHERE message_id IN (?, ?) ORDER BY id",
  repliesA[1].id, repliesA[3].id,
);
assert(attsA.length === 2 && attsA[0].filename === "keyframe-1.png" && attsA[1].filename === "keyframe-2.png",
  "关键帧附件绑在各自消息上、可见");
assert(row("SELECT host_status FROM messages WHERE id = ?", qA).host_status === "replied", "问题结算为已回复");
const execRowA = row("SELECT * FROM message_executions WHERE id = ?", execA);
assert(execRowA.status === "replied" && execRowA.reply_message_id === repliesA[0].id,
  "执行结算且成果指针指首条");
assert(rows("SELECT id FROM messages WHERE reply_to_id = ? AND sender_type = 'system' AND content LIKE '%未覆盖当前问题%'", qA).length === 0,
  "没有误报迟到系统说明");
await Actions.syncHub.handler(ctx, { console: false });
assert(memberReplies(qA).length === 4, "重复同步不重复入库同轮消息");

// ---------- 场景 B：编辑问题后旧轮后续仍折叠，且不重复折 ----------
const qB = seedQuestion({ content: "改过的问题", revision: 2, hostStatus: "replied" });
const execB = seedExecution(qB, { revision: 1, status: "replied" });
run(
  `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, reply_to_id, source_key, superseded_at, created_at)
   VALUES (?, 'member', ?, ?, '旧修订首条回复', ?, 'hub:56:201', ?, ?)`,
  sessionId, member.id, member.name, qB, now - 50_000, now - 90_000,
);
seedDispatch(qB, execB, { channelId: 56, hubMessageId: 200, status: "done", revision: 1, hubReplyMessageId: 201 });
channels.set(56, [
  agentItem(201, "旧修订首条回复", 90_000),
  agentItem(202, "旧修订的后续补充", 80_000),
]);
await Actions.syncHub.handler(ctx, { console: false });
const lateB = rows("SELECT * FROM messages WHERE source_key = 'hub:56:202'");
assert(lateB.length === 1 && lateB[0].superseded_at !== null, "编辑后旧轮后续仍折成旧版本");
await Actions.syncHub.handler(ctx, { console: false });
assert(rows("SELECT * FROM messages WHERE source_key = 'hub:56:202'").length === 1,
  "真迟到行保留 hub 键，重复同步不重复折叠入库");

// ---------- 场景 C：停止后迟到不拉回；中转写回已取消执行仍被拒 ----------
const qC = seedQuestion({ content: "停掉的问题", hostStatus: "cancelled" });
const execC = seedExecution(qC, { status: "cancelled" });
seedDispatch(qC, execC, { channelId: 57, hubMessageId: 300, status: "cancelled", error: "已停止等待" });
channels.set(57, [agentItem(301, "停止后才到的回复", 60_000)]);
await Actions.syncHub.handler(ctx, { console: false });
assert(memberReplies(qC).length === 0, "停止等待的派发回复不拉回会话");
const rejectedC = await Actions.postMemberMessage.handler(ctx, {
  memberId: member.id,
  content: "停止后写回的内容",
  images: [],
  replyToMessageId: qC,
  sessionId,
  usageInputTokens: null,
  usageOutputTokens: null,
  usageTotalTokens: null,
  durationMs: null,
  reasoningText: "",
  toolTrace: [],
  executionId: execC,
  revision: 1,
});
assert(rejectedC.accepted === false, "已取消执行的写回仍被拒");
assert(row("SELECT superseded_at FROM messages WHERE id = ?", rejectedC.messageId).superseded_at !== null,
  "已取消执行的写回折成旧版本留档");

// ---------- 场景 D：已被新执行取代（重新生成）后旧轮后续仍折叠 ----------
const qD = seedQuestion({ content: "重新生成的问题" });
const execD1 = seedExecution(qD, { attempt: 1, status: "replied" });
seedExecution(qD, { attempt: 2, status: "processing" });
run(
  `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, reply_to_id, source_key, superseded_at, created_at)
   VALUES (?, 'member', ?, ?, '被重新生成替换的首条', ?, 'hub:58:401', ?, ?)`,
  sessionId, member.id, member.name, qD, now - 50_000, now - 90_000,
);
seedDispatch(qD, execD1, { channelId: 58, hubMessageId: 400, status: "done", hubReplyMessageId: 401 });
channels.set(58, [
  agentItem(401, "被重新生成替换的首条", 90_000),
  agentItem(402, "旧执行迟到的后续", 80_000),
]);
await Actions.syncHub.handler(ctx, { console: false });
const lateD = rows("SELECT * FROM messages WHERE source_key = 'hub:58:402'");
assert(lateD.length === 1 && lateD[0].superseded_at !== null, "已被新执行取代的旧轮后续仍折叠");

// ---------- 场景 E：存量误折恢复（确证同轮后续才恢复） ----------
const qE = seedQuestion({ content: "存量误折的问题", hostStatus: "replied" });
const execE = seedExecution(qE, { status: "replied" });
seedDispatch(qE, execE, { channelId: 59, hubMessageId: 500, status: "done", hubReplyMessageId: 501 });
run(
  `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, reply_to_id, source_key, created_at)
   VALUES (?, 'member', ?, ?, '首条判断，先发关键帧', ?, 'hub:59:501', ?)`,
  sessionId, member.id, member.name, qE, now - 90_000,
);
const foldedIds = [];
for (const content of ["（见附件）", "再回答 6 个问题", "再回答 6 个问题"]) {
  run(
    `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, reply_to_id, source_key, superseded_at, created_at)
     VALUES (?, 'member', ?, ?, ?, ?, NULL, ?, ?)`,
    sessionId, member.id, member.name, content, qE, now - 80_000, now - 80_000,
  );
  foldedIds.push(row("SELECT id FROM messages ORDER BY id DESC").id);
  run(
    `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, reply_to_id, created_at)
     VALUES (?, 'system', ?, '系统', '这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。', ?, ?)`,
    sessionId, member.id, qE, now - 80_000,
  );
}
run(
  `INSERT INTO attachments (message_id, session_id, blob_key, filename, mime_type, size_bytes, kind, origin, created_at)
   VALUES (?, ?, 'blob-kf-old', 'keyframe-old.png', 'image/png', 1234, 'image', 'hub', ?)`,
  foldedIds[0], sessionId, now - 80_000,
);
// 判定不了的不恢复：已取消执行的折叠行、无 Hub 派发绑定的折叠行。
const qF = seedQuestion({ content: "真迟到存量", hostStatus: "cancelled" });
const execF = seedExecution(qF, { status: "cancelled" });
seedDispatch(qF, execF, { channelId: 60, hubMessageId: 600, status: "cancelled", error: "已停止等待" });
run(
  `INSERT INTO messages (session_id, sender_type, member_id, sender_name, content, reply_to_id, source_key, superseded_at, created_at)
   VALUES (?, 'member', ?, ?, '真迟到内容', ?, NULL, ?, ?)`,
  sessionId, member.id, member.name, qF, now - 80_000, now - 80_000,
);
const foldedF = row("SELECT id FROM messages ORDER BY id DESC").id;

const repair = await Actions.repairHubFollowUpReplies.handler(ctx, {});
assert(repair.recovered === 2, `存量误折恢复 2 条（实际 ${repair.recovered}，重复折叠只恢复一条）`);
assert(repair.removedDuplicates === 1, `重复折叠副本删除 1 条（实际 ${repair.removedDuplicates}）`);
assert(row("SELECT superseded_at FROM messages WHERE id = ?", foldedIds[0]).superseded_at === null,
  "误折附件消息恢复正常显示");
assert(row("SELECT superseded_at FROM messages WHERE id = ?", foldedIds[1]).superseded_at === null,
  "误折文字消息恢复正常显示");
assert(row("SELECT id FROM messages WHERE id = ?", foldedIds[2]) === null,
  "重复折叠的同内容副本已删除，不再成串折叠占屏");
assert(rows("SELECT id FROM messages WHERE reply_to_id = ? AND sender_type = 'system' AND content LIKE '%未覆盖当前问题%'", qE).length === 0,
  "误报系统说明随恢复清除");
assert(row("SELECT superseded_at FROM messages WHERE id = ?", foldedF).superseded_at !== null,
  "真迟到存量不乱恢复");
const repairAgain = await Actions.repairHubFollowUpReplies.handler(ctx, {});
assert(repairAgain.recovered === 0 && repairAgain.removedDuplicates === 0, "恢复幂等，重复跑不重复恢复/删除");
assert(hubPosts === 0, "全程零 Hub POST（不真实派发）");

console.log(`\n全部 ${passed} 条断言通过`);
