// 专项断言：回流/派发提速（2026-12-20 实测派发中位 6.0s、
// 回流中位 12.5s 后优化）。零付费、不真实派发：内存 SQLite 跑
// 全部迁移，Actions handler 直调，Hub HTTP 全 mock 并计数。
// 覆盖：首条回复落地+分步时间戳+duration_ms 语义不变、
// lastOkAt 落库节流、跟随窗口从上次回复处起拉（不重拉大窗口、
// 结论不重复、下一派发划界）、迟到失败 15 秒节流扫描、派发
// 成员列表/频道成员/DM 频道缓存、缓存频道 404 清缓存重试。
// 运行：bun tests/check-latency.mjs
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

// ---------- mock Hub：计数 + 频道消息分桶 ----------
const channels = new Map();
const counts = { agents: 0, channelCreate: 0, membersAdd: 0, dmOpen: 0, messagePost: 0 };
const messageFetches = []; // {channelId, after}
let nextHubMessageId = 1000;
const postedToChannels = [];
async function mockPrivileged(_descriptor, args) {
  const url = String(args?.url ?? "");
  const method = args?.method ?? "GET";
  const json = (data, status = 200) => ({
    status,
    bodyText: JSON.stringify({ data }),
  });
  if (url.includes("/api/agents/muse-quotas")) return json([]);
  if (url.includes("/hubctl-status")) return json({ installed: true });
  if (/\/api\/agents(\?|$)/.test(url)) {
    counts.agents += 1;
    return json({
      items: [
        { id: 7, handle: "executor1", display_name: "执行一号", role: "executor", status: "idle" },
      ],
    });
  }
  const mediaMatch = url.match(/\/api\/media\/([A-Za-z0-9._-]+)/);
  if (mediaMatch) {
    return { status: 200, contentType: "image/png", bodyText: "", bodyBase64: TINY_PNG };
  }
  const dmMatch = url.match(/\/api\/channels\/dm\/(\d+)$/);
  if (dmMatch && method === "POST") {
    counts.dmOpen += 1;
    return json({ id: 901 });
  }
  const membersMatch = url.match(/\/api\/channels\/(\d+)\/members$/);
  if (membersMatch && method === "POST") {
    counts.membersAdd += 1;
    return json({});
  }
  const msgMatch = url.match(/\/api\/channels\/(\d+)\/messages/);
  if (msgMatch) {
    const channelId = Number(msgMatch[1]);
    if (method === "POST") {
      counts.messagePost += 1;
      postedToChannels.push(channelId);
      if (channelId === 999) {
        return { status: 404, bodyText: JSON.stringify({ detail: "channel not found" }) };
      }
      nextHubMessageId += 1;
      return json({ id: nextHubMessageId, content: "", sender_type: "human", sender_id: null, sender_name: "admin", created_at: iso(0), meta: {} });
    }
    const after = Number(new URL(url).searchParams.get("after_id") ?? 0);
    messageFetches.push({ channelId, after });
    const items = channels.get(channelId) ?? [];
    const page = after > 0 ? items.filter((item) => item.id > after) : items;
    return json({ items: page.slice(0, 100) });
  }
  if (/\/api\/channels(\?|$)/.test(url)) {
    if (method === "POST") {
      counts.channelCreate += 1;
      return json({ id: 900 });
    }
    return json({ items: [] });
  }
  if (url.includes("/api/interactions")) return json({ items: [] });
  if (url.includes("/api/tasks")) return json({ items: [] });
  throw new Error(`mock 未覆盖的特权调用：${method} ${url}`);
}
const ctx = {
  db: () => db,
  invalidateQueries: () => undefined,
  agent: { spawnTask: async () => ({ ok: true }) },
  inference: { complete: async () => "" },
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
run("INSERT INTO sessions (title, created_at, updated_at) VALUES ('延迟测试', ?, ?)", now, now);
const sessionId = row("SELECT id FROM sessions ORDER BY id DESC").id;
run(
  `INSERT INTO hub_config (id, base_url, username, password_cipher, jwt, jwt_expires_at, general_channel_id, last_sync_at, last_ok_at, updated_at)
   VALUES (1, 'https://hub.example', 'admin', 'dummy', 'mock-jwt', ?, 55, ?, ?, ?)`,
  now + 3600_000, now, now - 5_000, now,
);
run("INSERT INTO app_meta (key, value) VALUES ('hub_followup_repair_at', ?)", String(now));

let execSeq = 0;
function seedQuestion(content) {
  run(
    `INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, host_status, revision, created_at)
     VALUES (?, 'user', 'Wang', ?, ?, 'processing', 1, ?)`,
    sessionId, content, JSON.stringify([member.id]), now - 120_000,
  );
  return row("SELECT id FROM messages ORDER BY id DESC").id;
}
function seedExecution(questionId, status = "processing") {
  execSeq += 1;
  run(
    `INSERT INTO message_executions (user_message_id, session_id, member_id, revision, attempt, route, status, source_key, created_at, updated_at)
     VALUES (?, ?, ?, 1, 1, 'hub', ?, ?, ?, ?)`,
    questionId, sessionId, member.id, status, `exec:lat:${execSeq}`, now - 120_000, now - 120_000,
  );
  return row("SELECT id FROM message_executions ORDER BY id DESC").id;
}
function seedDispatch(questionId, executionId, opts) {
  run(
    `INSERT INTO hub_dispatches (user_message_id, session_id, member_id, hub_agent_id, hub_channel_id, hub_message_id, status, error, execution_id, message_revision, hub_reply_message_id, hub_last_reply_message_id, last_reply_at, follow_up_closed_at, attachments_synced_at, created_at, updated_at)
     VALUES (?, ?, ?, 7, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    questionId, sessionId, member.id, opts.channelId, opts.hubMessageId,
    opts.status ?? "pending", opts.error ?? null, executionId,
    opts.hubReplyMessageId ?? null, opts.hubLastReplyMessageId ?? null,
    opts.lastReplyAt ?? null, opts.followUpClosedAt ?? null,
    opts.attachmentsSyncedAt ?? null, now - 120_000, now - 60_000,
  );
  return row("SELECT id FROM hub_dispatches ORDER BY id DESC").id;
}
const agentItem = (id, content, msAgo, attachments) => ({
  id, sender_type: "agent", sender_id: 7, sender_name: "executor1",
  content, created_at: iso(msAgo), meta: attachments ? { attachments } : {},
});
const memberReplies = (questionId) =>
  rows("SELECT * FROM messages WHERE reply_to_id = ? AND sender_type = 'member' ORDER BY id", questionId);
async function syncHub() {
  // 入站扫描节流保持新鲜，隔离回流断言（入站本身有既有套件覆盖）。
  run(
    "INSERT INTO app_meta (key, value) VALUES ('hub_inbound_last_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    String(Date.now()),
  );
  return Actions.syncHub.handler(ctx, { console: false });
}

// ---------- A：首条回复落地 + 分步时间戳 + lastOkAt 节流 ----------
const qA = seedQuestion("@执行一号 测试A");
const dA = seedDispatch(qA, seedExecution(qA), { channelId: 66, hubMessageId: 10 });
channels.set(66, [agentItem(11, "A 的回复", 30_000)]);
const lastOkBeforeA = row("SELECT last_ok_at FROM hub_config WHERE id = 1").last_ok_at;
const syncA = await syncHub();
assert(syncA.repliesLanded >= 1, "A 首条回复落地");
const repliesA = memberReplies(qA);
assert(repliesA.length === 1 && repliesA[0].content.includes("A 的回复"), "A 回复内容正确且只一条");
const dispatchA = row("SELECT * FROM hub_dispatches WHERE id = ?", dA);
assert(dispatchA.status === "done", "A 派发结算 done");
assert(Math.abs(dispatchA.first_reply_at - (now - 30_000)) < 2_000, "A first_reply_at = Hub 首条回复时间");
assert(dispatchA.landed_at >= dispatchA.first_reply_at, "A landed_at 记录入库时刻");
assert(Math.abs(repliesA[0].duration_ms - 90_000) < 2_000, "A duration_ms 语义不变（回复时间-派发创建）");
assert(
  row("SELECT last_ok_at FROM hub_config WHERE id = 1").last_ok_at === lastOkBeforeA,
  "A lastOkAt 30 秒内节流不重复落库",
);

// ---------- B：跟随窗口截断 + 结论落地 + 划界 + 不重复 ----------
run("UPDATE hub_config SET last_ok_at = ? WHERE id = 1", now - 60_000);
const qB = seedQuestion("@执行一号 测试B");
const dB = seedDispatch(qB, seedExecution(qB, "replied"), {
  channelId: 77, hubMessageId: 100, status: "done",
  hubReplyMessageId: 500, hubLastReplyMessageId: 500,
  lastReplyAt: now - 60_000, attachmentsSyncedAt: now - 60_000,
});
// 下一条派发划界：601 是边界之后的消息，不属于 B 这一轮。
const qB2 = seedQuestion("@执行一号 测试B2");
seedDispatch(qB2, seedExecution(qB2, "replied"), {
  channelId: 77, hubMessageId: 600, status: "done", followUpClosedAt: now - 60_000,
});
channels.set(77, [
  agentItem(501, "B 的结论", 10_000),
  agentItem(502, "（见附件）", 9_000, [{ file_id: "f1", filename: "a.png", mime: "image/png" }]),
  agentItem(601, "不属于 B 的消息", 5_000),
]);
messageFetches.length = 0;
await syncHub();
const fetches77 = messageFetches.filter((f) => f.channelId === 77);
assert(fetches77.length > 0 && fetches77.every((f) => f.after >= 500), "B 跟随窗口从上次回复处起拉，不重拉大窗口");
const repliesB = memberReplies(qB);
assert(repliesB.some((m) => m.content.includes("B 的结论")), "B 结论跟随落地原会话");
assert(!repliesB.some((m) => m.content.includes("不属于 B")), "B 下一派发划界不串话");
assert(row("SELECT hub_last_reply_message_id FROM hub_dispatches WHERE id = ?", dB).hub_last_reply_message_id === 502, "B 跟随水位推进到 502");
assert(row("SELECT last_ok_at FROM hub_config WHERE id = 1").last_ok_at > now - 60_000, "B lastOkAt 超过 30 秒照常更新");
const replyCountB = repliesB.length;
messageFetches.length = 0;
await syncHub();
assert(memberReplies(qB).length === replyCountB, "B 重复同步不重复入库");

// ---------- C：迟到失败 15 秒节流 ----------
const qC = seedQuestion("@执行一号 测试C");
seedDispatch(qC, seedExecution(qC, "failed"), {
  channelId: 88, hubMessageId: 10, status: "failed", error: "超过 15 分钟没等到回复",
});
channels.set(88, [agentItem(11, "C 的迟到回复", 20_000)]);
run(
  "INSERT INTO app_meta (key, value) VALUES ('hub_late_scan_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  String(Date.now()),
);
messageFetches.length = 0;
await syncHub();
assert(memberReplies(qC).length === 0, "C 迟到扫描节流期内不拉取");
assert(!messageFetches.some((f) => f.channelId === 88), "C 节流期内不请求迟到频道窗口");
run("UPDATE app_meta SET value = ? WHERE key = 'hub_late_scan_at'", String(Date.now() - 60_000));
await syncHub();
assert(memberReplies(qC).some((m) => m.content.includes("C 的迟到回复")), "C 节流过期后迟到回复补入");

// ---------- D：派发缓存（成员列表/频道成员/DM）+ 404 自愈 ----------
const sendArgs = (sid, content) => ({
  sessionId: sid, content, targetMemberIds: [member.id], attachmentIds: [],
  quoteMessageId: null, quoteExcerpt: "", quotes: [], roundKind: "",
  chainMode: "auto", skillId: null, skillAuto: true, clientRequestKey: "",
  costConfirmed: false, budgetTokens: null,
});
async function waitForDispatch(messageId) {
  for (let i = 0; i < 100; i += 1) {
    const dispatch = row(
      "SELECT * FROM hub_dispatches WHERE user_message_id = ? ORDER BY id DESC",
      messageId,
    );
    if (dispatch && (dispatch.sent_at || dispatch.status === "failed")) return dispatch;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`派发超时未完成 message=${messageId}`);
}
run("INSERT INTO sessions (title, created_at, updated_at) VALUES ('派发缓存测试', ?, ?)", now, now);
const groupSessionId = row("SELECT id FROM sessions ORDER BY id DESC").id;
const send1 = await Actions.sendMessage.handler(ctx, sendArgs(groupSessionId, "第一条派发测试"));
const dispatch1 = await waitForDispatch(send1.messageId);
assert(dispatch1.status === "pending" && dispatch1.hub_channel_id === 900, "D1 群聊派发进会话专属频道");
assert(dispatch1.assembled_at && dispatch1.upload_done_at && dispatch1.post_started_at && dispatch1.sent_at, "D1 分步时间戳齐全（组装/上传/POST开始/POST成功）");
assert(dispatch1.post_started_at <= dispatch1.sent_at, "D1 POST 开始不晚于 POST 成功");
const agentsAfterFirst = counts.agents;
const membersAddAfterFirst = counts.membersAdd;
assert(membersAddAfterFirst === 1, "D1 首次派发补加频道成员一次");
const send2 = await Actions.sendMessage.handler(ctx, sendArgs(groupSessionId, "第二条派发测试"));
const dispatch2 = await waitForDispatch(send2.messageId);
assert(dispatch2.status === "pending" && dispatch2.hub_channel_id === 900, "D2 第二条派发复用会话频道");
assert(counts.agents === agentsAfterFirst, "D2 成员列表走 30 秒缓存不重复拉取");
assert(counts.membersAdd === membersAddAfterFirst, "D2 频道成员已确认不重复 POST 加成员");

run(
  "INSERT INTO sessions (title, direct_member_id, created_at, updated_at) VALUES ('1v1 延迟测试', ?, ?, ?)",
  member.id, now, now,
);
const dmSessionId = row("SELECT id FROM sessions ORDER BY id DESC").id;
const send3 = await Actions.sendMessage.handler(ctx, sendArgs(dmSessionId, "单聊第一条"));
const dispatch3 = await waitForDispatch(send3.messageId);
assert(dispatch3.hub_channel_id === 901 && counts.dmOpen === 1, "D3 单聊首次打开 DM 频道");
const send4 = await Actions.sendMessage.handler(ctx, sendArgs(dmSessionId, "单聊第二条"));
const dispatch4 = await waitForDispatch(send4.messageId);
assert(dispatch4.hub_channel_id === 901 && counts.dmOpen === 1, "D4 单聊复用 DM 频道缓存不重复打开");
// 缓存频道已被删：POST 明确 404 → 清缓存重开重试一次。
run("UPDATE app_meta SET value = '999' WHERE key = 'hub-dm-channel:7'");
const send5 = await Actions.sendMessage.handler(ctx, sendArgs(dmSessionId, "单聊第三条"));
const dispatch5 = await waitForDispatch(send5.messageId);
assert(dispatch5.status === "pending" && dispatch5.hub_channel_id === 901, "D5 缓存频道 404 清缓存重开重试成功");
assert(counts.dmOpen === 2, "D5 只重开一次 DM 频道");
assert(row("SELECT value FROM app_meta WHERE key = 'hub-dm-channel:7'").value === "901", "D5 DM 缓存已更新为新频道");

console.log(`\n全部 ${passed} 条断言通过`);
