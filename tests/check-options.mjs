// 成员回复选项按钮（2026-12-21）：原生 widget 经 Hub 同步丢失
// （msg1256 入库只有正文实证），改约定「选项：」文本格式 +
// 原生 meta 归一化 + 存量补回。零付费：内存 SQLite、特权 mock，
// 不真实派发、不调用任何模型。
// 运行：bun tests/check-options.mjs
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions.ts";
import {
  extractNativeOptions,
  normalizeReplyContent,
  parseReplyOptions,
} from "../server/src/replyOptions.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};

// ---- 解析口径 ----
const d1 = parseReplyOptions(
  "好，D1 定版就这么定了。接下来你想怎么走，点一下就行：\n\n选项：\n- 《一笑倾城》能用，我套上发 D1\n- 先不发，开始做 D2\n- 先暂停，等我消息",
);
assert(d1?.options.length === 3, "D1 三选项解析");
assert(d1.body.endsWith("点一下就行："), "正文与选项块分离");
assert(
  parseReplyOptions("结论如下。\n\n- 甲\n- 乙") === null,
  "无「选项：」标题的普通清单不误判",
);
assert(
  parseReplyOptions("选项：\n- 只有一个") === null,
  "单个选项不渲染按钮",
);
assert(
  parseReplyOptions("选项：\n- 甲\n- 乙\n补充一句") === null,
  "选项后还有正文不解析（不吃内容）",
);
assert(
  parseReplyOptions("示例：\n```\n选项：\n- 甲\n- 乙\n```") === null,
  "代码块里的选项示例不解析",
);
assert(
  parseReplyOptions("请选择：\n1. 甲方案\n2、乙方案")?.options.join() ===
    "甲方案,乙方案",
  "请选择+编号行也解析",
);
assert(
  parseReplyOptions(`选项：\n${"- 选项\n".repeat(7)}`) === null,
  "超过 6 个不解析",
);

// ---- 原生数据归一化 ----
assert(
  extractNativeOptions({ options: [{ label: "甲" }, { label: "乙" }] })
    .join() === "甲,乙",
  "meta.options 对象数组提取",
);
assert(
  extractNativeOptions({ widget: { choices: ["甲", "乙", "丙"] } }).length ===
    3,
  "meta.widget.choices 嵌套提取",
);
assert(
  extractNativeOptions({ interactions: [{ label: "批准" }, { label: "拒绝" }] })
    .length === 0,
  "审批 interactions 不当选项",
);
assert(
  extractNativeOptions({ attachments: [{ filename: "a.png" }] }).length === 0,
  "附件 meta 不误提取",
);
const normalized = normalizeReplyContent("点一下就行：", ["甲", "乙"]);
assert(
  parseReplyOptions(normalized)?.options.join() === "甲,乙",
  "原生选项归一化成文本块可解析",
);
const tokenOnly = normalizeReplyContent(
  "点一下就行： [[hatch_widget:widget-123]]",
);
assert(
  !tokenOnly.includes("hatch_widget") && tokenOnly.includes("显示不出来"),
  "只有 widget token 时摘除并如实标注",
);
const already = "正文\n\n选项：\n- 甲\n- 乙";
assert(
  normalizeReplyContent(already, ["丙", "丁"]) === already,
  "已有文本选项块不重复追加原生选项",
);

// ---- 入库与补回（内存 DB） ----
const migrationFiles = readdirSync(new URL("../drizzle", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort();
const sqlite = new Database(":memory:");
for (const file of migrationFiles) {
  const sqlText = readFileSync(
    new URL(`../drizzle/${file}`, import.meta.url),
    "utf8",
  );
  for (const stmt of sqlText.split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt);
  }
}
const rawDb = drizzle(sqlite);
const db = new Proxy(rawDb, {
  get(target, prop) {
    if (prop === "batch") {
      return async (stmts) => {
        let r;
        for (const st of stmts) r = await st;
        return r;
      };
    }
    const v = target[prop];
    return typeof v === "function" ? v.bind(target) : v;
  },
});
const row = (q, ...p) => sqlite.query(q).get(...p);
let spawnCount = 0;
const ctx = {
  db: () => db,
  invalidateQueries: () => undefined,
  agent: {
    spawnTask: async () => {
      spawnCount += 1;
      return { ok: true };
    },
  },
  blobs: {
    getUrl: async (key) => `./blobs/${key}`,
    put: async () => undefined,
    delete: async () => undefined,
    head: async () => null,
  },
  executePrivileged: async () => {
    throw new Error("mock 不应调用特权通道");
  },
  spaceDir: "/tmp",
};

await Actions.createApproval.handler(ctx, {
  title: "种子",
  detail: "",
  memberId: null,
});
const host = row("SELECT * FROM members WHERE is_host=1");
const session = row("SELECT * FROM sessions ORDER BY id LIMIT 1");
assert(host && session, "种子成员与会话就绪");

// 总管写回带选项块：原样入库可解析（模拟成员按约定回复）。
const posted = await Actions.postHostMessage.handler(ctx, {
  content:
    "好，D1 定版就这么定了。接下来你想怎么走，点一下就行：\n\n选项：\n- 《一笑倾城》能用，我套上发 D1\n- 先不发，开始做 D2\n- 先暂停，等我消息",
  replyToMessageId: null,
  sessionId: session.id,
  executionId: null,
  revision: null,
});
const stored = row("SELECT content FROM messages WHERE id=?", posted.messageId);
assert(
  parseReplyOptions(stored.content)?.options.length === 3,
  "带选项块的成员回复入库可解析渲染",
);

// 存量补回：正文逐字校验、幂等、非成员拒绝。
const legacy = await Actions.postHostMessage.handler(ctx, {
  content: "好，D1 定版就这么定了。接下来你想怎么走，点一下就行：",
  replyToMessageId: null,
  sessionId: session.id,
  executionId: null,
  revision: null,
});
const wrong = await Actions.restoreReplyOptions.handler(ctx, {
  messageId: legacy.messageId,
  options: ["甲", "乙"],
  expectedContent: "对不上的正文",
});
assert(!wrong.ok, "正文不一致不补（防补错消息）");
const restored = await Actions.restoreReplyOptions.handler(ctx, {
  messageId: legacy.messageId,
  options: ["《一笑倾城》能用，我套上发 D1", "先不发，开始做 D2", "先暂停，等我消息"],
  expectedContent: "好，D1 定版就这么定了。接下来你想怎么走，点一下就行：",
});
assert(restored.ok, "存量消息按截图选项补回");
const again = await Actions.restoreReplyOptions.handler(ctx, {
  messageId: legacy.messageId,
  options: ["甲", "乙"],
  expectedContent: "",
});
assert(
  again.ok &&
    parseReplyOptions(
      row("SELECT content FROM messages WHERE id=?", legacy.messageId).content,
    )?.options.length === 3,
  "重复补回幂等不追加",
);

// 点选发送模拟：以 Wang 身份把选项文本发回同一会话、只派发
// 该成员（走 sendMessage 现有路径；总管进队列由 spawn 通知，
// 不真实调用模型）。
const before = spawnCount;
const sent = await Actions.sendMessage.handler(ctx, {
  sessionId: session.id,
  content: "先不发，开始做 D2",
  targetMemberIds: [host.id],
  attachmentIds: [],
  quoteMessageId: null,
  quoteExcerpt: "",
  quoteSenderName: "",
  quotes: [],
  roundKind: "",
  chainMode: "auto",
  skillId: null,
  skillAuto: true,
  clientRequestKey: "",
  costConfirmed: false,
  budgetTokens: null,
});
const sentRow = row("SELECT * FROM messages WHERE id=?", sent.messageId);
assert(
  sentRow.sender_type === "user" &&
    sentRow.content === "先不发，开始做 D2" &&
    JSON.parse(sentRow.target_member_ids).join() === String(host.id),
  "点选以 Wang 身份发回同一会话、只派发该成员",
);
for (let i = 0; i < 40 && spawnCount === before; i += 1) {
  await new Promise((r) => setTimeout(r, 25));
}
assert(
  spawnCount > before || sentRow.host_status === "pending",
  "点选走现有派发通知路径（进总管队列）",
);

// 身份文档带选项约定（Muse 成员文档变更自动补发的前提）。
const state = await Actions.getState.handler(ctx, { sessionId: session.id });
const hostDoc = state.members.find((m) => m.id === host.id)?.identityDoc ?? "";
assert(
  hostDoc.includes("选项：") && hostDoc.includes("原生选项按钮"),
  "默认身份文档含选项约定",
);

console.log(`\n全部 ${passed} 条断言通过`);
