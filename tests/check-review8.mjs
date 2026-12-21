// 第八轮：配置升级私人内容保护（全文比较）+ 多行注释整块
// 处理 + 生图指令否定语义 + 生图快照完全固定 + 尺寸降级显
// 示准确。零付费：内存 SQLite、fetch/特权全 mock，模拟请求
// 断言，不真实调用任何模型/生图 API。
// 运行：bun tests/check-review8.mjs
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions.ts";
import { DETAILED_AGENTS_DOCS } from "../server/src/agentsDetailed.ts";
import {
  LITE_AGENTS_DOCS,
  LITE_GLOBAL_AGENTS,
  LITE_GLOBAL_USER,
} from "../server/src/agentsLite.ts";
import { encryptSecret } from "../server/src/hub.ts";
import {
  BUILTIN_SKILLS,
  LEGACY_BUILTIN_SKILLS_V1,
  matchSkill,
} from "../server/src/skills.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};
const migrationFiles = readdirSync(new URL("../drizzle", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort();
const sqlite = new Database(":memory:");
for (const file of migrationFiles) {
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
        let r;
        for (const st of stmts) r = await st;
        return r;
      };
    }
    const v = target[prop];
    return typeof v === "function" ? v.bind(target) : v;
  },
});
const rows = (q, ...p) => sqlite.query(q).all(...p);
const row = (q, ...p) => sqlite.query(q).get(...p);
const now = Date.now();
let spawnCount = 0;
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const failBlobKeys = new Set();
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
  executePrivileged: async (_contract, args) => {
    if (args && typeof args === "object" && "op" in args) {
      return { ok: true, value: "mock-key", iv: "", error: null };
    }
    if (args && typeof args === "object" && "blobKey" in args) {
      if (failBlobKeys.has(args.blobKey)) {
        return {
          ok: false,
          dataBase64: "",
          sizeBytes: 0,
          totalSizeBytes: 0,
          error: "mock 读不到",
          debug: "",
        };
      }
      return {
        ok: true,
        dataBase64: PNG_B64,
        sizeBytes: 68,
        totalSizeBytes: 68,
        error: null,
        debug: "",
      };
    }
    throw new Error(`mock 未预期特权调用 ${JSON.stringify(Object.keys(args ?? {}))}`);
  },
  spaceDir: "/tmp",
};

// mock fetch：记录全部模拟请求，按 URL 返回聊天/生图 JSON。
const fetchCalls = [];
let editsShouldFail = false;
let sizeErrorOnce = false;
let policyReject = false;
globalThis.fetch = async (url, init = {}) => {
  const bodyText =
    typeof init.body === "string"
      ? init.body
      : init.body
        ? Buffer.from(init.body).toString("latin1")
        : "";
  fetchCalls.push({ url: String(url), bodyText, headers: init.headers ?? {} });
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: { "content-type": "application/json" },
    });
  if (String(url).includes("/images/edits") && editsShouldFail) {
    return json({ error: { message: "mock edits 拒绝" } }, 400);
  }
  if (String(url).includes("/images/generations") && policyReject) {
    return json({ error: { message: "prompt rejected by policy" } }, 400);
  }
  if (
    String(url).includes("/images/generations") &&
    sizeErrorOnce &&
    bodyText.includes("1024x1536")
  ) {
    sizeErrorOnce = false;
    return json({ error: { message: "invalid size for this model" } }, 400);
  }
  if (String(url).includes("/images/")) {
    return json({
      data: [{ b64_json: PNG_B64 }],
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    });
  }
  if (String(url).includes(":generateContent")) {
    return json({
      candidates: [
        {
          content: {
            parts: [
              { text: "已生成" },
              { inlineData: { data: PNG_B64, mimeType: "image/png" } },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
    });
  }
  return json({
    choices: [{ message: { content: "模拟回复" } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
};
const waitFor = async (fn, label) => {
  for (let i = 0; i < 200; i += 1) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待超时：${label}`);
};

await Actions.createApproval.handler(ctx, { title: "种子", detail: "", memberId: null });
sqlite
  .query(
    `INSERT INTO members (name, role, kind, provider_type, model_name, connection_status, enabled, is_builtin, is_host, color, symbol, sort_order, created_at, updated_at)
     VALUES ('DeepSeek', '推理与代码', 'ai', 'openai_compatible', 'deepseek-flash', 'connected', 1, 0, 0, '#4d6bfe', 'D', 8, ?, ?)`,
  )
  .run(now, now);
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('第八轮', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='第八轮'").id;
const memberByName = (name) => row("SELECT * FROM members WHERE name=?", name);
const ds = memberByName("DeepSeek");
const glm = memberByName("智谱 GLM");
const openAi = memberByName("OpenAI");
const docOf = async (memberId, kind, scope = "member") =>
  (await Actions.getAgentsConfig.handler(ctx, { memberId })).docs.find(
    (d) => d.scope === scope && d.kind === kind,
  );

// ---- 1) 配置升级私人内容保护：全文比较，不按标题/开头 ----
await Actions.applyDetailedAgentsConfig.handler(ctx, { dryRun: false });
// 全局 AGENTS 保留旧标题 + 追加私人规则；全局 USER 保留旧注释开头 + 私人偏好。
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "global", memberId: null, kind: "agents",
  content: "# AGENTS.md · 全局共用规矩\n- 用简体中文回复。\n- 私人规则：报价同时列人民币和美元。",
  expectedVersion: 0, append: false,
});
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "global", memberId: null, kind: "user",
  content: "<!-- USER.md · 关于 Wang -->\n报价同时列人民币和美元。",
  expectedVersion: 0, append: false,
});
// 成员 IDENTITY = 详细版原文 + 私人行（全文不等，保留）。
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: ds.id, kind: "identity",
  content: `${DETAILED_AGENTS_DOCS.deepseek.identity}\n私人行：DeepSeek 回答前先复核单位。`,
  expectedVersion: 1, append: false,
});
// GLM AGENTS = 详细版原文仅空白差异（CRLF/行尾空格/多空行，规范化后全文相等，可替换）。
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: glm.id, kind: "agents",
  content: `${DETAILED_AGENTS_DOCS.glm.agents.replace(/\n/g, "  \r\n")}\r\n\r\n\r\n`,
  expectedVersion: 1, append: false,
});
// OpenAI IDENTITY = 详细版原文一字不差（可替换）。
const lite = await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: false });
assert(lite.global.applied.length === 0, "全局两份含私人内容，升级一份不替换");
assert(
  lite.global.skipped.every((t) => t.includes("全文不一致") && t.includes("保留")),
  "全局跳过报告说明全文不一致保留私人规则",
);
const globalAgents = await docOf(null, "agents", "global");
const globalUser = await docOf(null, "user", "global");
assert(globalAgents.content.includes("报价同时列人民币和美元"), "全局 AGENTS 私人规则升级后仍生效");
assert(globalUser.content.includes("报价同时列人民币和美元"), "全局 USER 私人偏好升级后仍生效");
const dsIdentity = await docOf(ds.id, "identity");
assert(dsIdentity.content.includes("私人行：DeepSeek"), "成员 IDENTITY 模板+私人行保留不替换");
assert(
  lite.members.find((m) => m.seatKey === "deepseek").skipped.some((t) => t.includes("全文不一致")),
  "成员跳过报告说明全文不一致",
);
const glmAgents = await docOf(glm.id, "agents");
assert(glmAgents.content === LITE_AGENTS_DOCS.glm.agents, "仅空白差异的详细版规范化全文相等，正常升级精简版");
const openAiIdentity = await docOf(openAi.id, "identity");
assert(openAiIdentity.content === LITE_AGENTS_DOCS.openai.identity, "详细版原文一字不差正常升级");

// ---- 2) 多行注释整块处理：注入与升级过滤都不漏 ----
const dsMemoryBefore = await docOf(ds.id, "memory");
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: ds.id, kind: "memory",
  content: [
    "<!-- 待确认",
    "此偏好尚未定稿-注释中间行",
    "-->",
    "- 私人记录：计算要复核单位。",
    "<!-- 外层 <!-- 内层 --> 嵌套尾巴-不应注入 -->",
    "- 私人记录二：引用要署名。",
    "<!-- 未闭合注释",
    "未闭合尾巴-不应注入",
  ].join("\n"),
  expectedVersion: dsMemoryBefore.version, append: false,
});
const previewText = async (memberId, content, attachmentIds = []) =>
  (
    await Actions.getContextPreview.handler(ctx, {
      sessionId, targetMemberIds: [memberId], content,
      attachmentIds, quoteMessageId: null, quoteExcerpt: "",
      quoteSenderName: "", quotes: [], skillId: null, skillAuto: true,
    })
  ).assemblies[0];
const dsPreview = await previewText(ds.id, "你好");
const injected = `${dsPreview.systemContext}\n${dsPreview.assembledText}`;
assert(!injected.includes("注释中间行"), "多行注释中间行不进模型上下文");
assert(!injected.includes("嵌套尾巴"), "嵌套注释尾巴不进模型上下文");
assert(!injected.includes("未闭合尾巴"), "未闭合注释内容保守不注入");
assert(injected.includes("私人记录：计算要复核单位"), "注释外的私人记录正常注入");
assert(injected.includes("私人记录二"), "嵌套注释后的私人记录正常注入");
// 升级过滤：再跑 applyLite，MEMORY 私人行保留、注释整块不进保留行。
await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: false });
const dsMemoryAfter = await docOf(ds.id, "memory");
assert(dsMemoryAfter.content.includes("私人记录：计算要复核单位"), "升级后 MEMORY 私人行保留");
assert(!dsMemoryAfter.content.includes("注释中间行"), "升级过滤不把注释中间行留成私人记录");
assert(!dsMemoryAfter.content.includes("嵌套尾巴"), "升级过滤整块删嵌套注释");
assert(!dsMemoryAfter.content.includes("未闭合尾巴"), "升级过滤整块删未闭合注释");
// SOUL 同口径：多行注释 + 私人语气行。
const glmSoulBefore = await docOf(glm.id, "soul");
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: glm.id, kind: "soul",
  content: "<!-- 语气草稿\nSOUL注释中间行\n-->\n语气克制，不用感叹号。",
  expectedVersion: glmSoulBefore.version, append: false,
});
await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: false });
const glmSoulAfter = await docOf(glm.id, "soul");
assert(glmSoulAfter.content.includes("语气克制"), "SOUL 私人语气行升级后保留");
assert(!glmSoulAfter.content.includes("SOUL注释中间行"), "SOUL 多行注释整块删除不漏行");
const glmPreview = await previewText(glm.id, "你好");
assert(
  !`${glmPreview.systemContext}\n${glmPreview.assembledText}`.includes("SOUL注释中间行"),
  "SOUL 注释不进模型上下文",
);

// ---- 3) 生图指令否定语义（预览明示判断）----
const upload = async (filename) =>
  (
    await Actions.uploadAttachment.handler(ctx, {
      sessionId, filename, mimeType: "image/png", dataBase64: PNG_B64,
    })
  ).attachment;
const refImage = await upload("参考图.png");
const openAiImage = row("SELECT * FROM members WHERE provider_type='openai-image'");
const geminiImage = row("SELECT * FROM members WHERE provider_type='gemini-image'");
const setSelection = (memberId, model) =>
  sqlite
    .query("UPDATE sessions SET model_selections=? WHERE id=?")
    .run(JSON.stringify({ [memberId]: model }), sessionId);
const imagePreview = async (member, model, content, withRef = true) => {
  setSelection(member.id, model);
  return previewText(member.id, content, withRef ? [refImage.id] : []);
};
const intentCases = [
  // [指令, 型号, 期望接口, 期望计划发送, 期望 quality(空=不查)]
  ["参考这张图做纯文字海报", "gpt-image-2.6-sunburst", "edits", 1, "high"],
  ["不要忽略参考图，只改背景", "gpt-image-2.6-flare", "edits", 1, "low"],
  ["别不用参考图，换个背景", "gpt-image-2.6-flare", "edits", 1, ""],
  ["把这张草稿精修成正式成图", "gpt-image-2.6-flare", "edits", 1, "high"],
  ["不需要高质量，按参考图来", "gpt-image-2.6-sunburst", "edits", 1, "medium"],
  ["无需高质量", "gpt-image-2.6-sunburst", "edits", 1, "medium"],
  ["别用高质量，低质量即可", "gpt-image-2.6-sunburst", "edits", 1, "low"],
  ["快速出图，按参考图", "gpt-image-2.6-sunburst", "edits", 1, "low"],
  ["不要低质量，按参考图精细一点", "gpt-image-2.6-flare", "edits", 1, "high"],
  ["不用参考图，画一只猫", "gpt-image-2.6-flare", "generations", 0, ""],
  ["别用参考图", "gpt-image-2.6-flare", "generations", 0, ""],
  ["无需参考图，纯文字生成一只猫", "gpt-image-2.6-flare", "generations", 0, ""],
  ["不要参考这张图", "gpt-image-2.6-flare", "generations", 0, ""],
  ["忽略参考图，按描述重绘", "gpt-image-2.6-flare", "generations", 0, ""],
  ["参考图不用了，画新的", "gpt-image-2.6-flare", "generations", 0, ""],
];
for (const [content, model, endpoint, planned, quality] of intentCases) {
  const assembly = await imagePreview(openAiImage, model, content);
  assert(
    assembly.imageEndpoint === endpoint && assembly.imageReferenceCount === planned,
    `「${content}」→ ${endpoint} 计划发送 ${planned} 张`,
  );
  assert(assembly.imageAttachedCount === 1, `「${content}」挂载数与计划发送数分开显示`);
  if (quality) {
    assert(assembly.imageQuality === quality, `「${content}」quality ${quality}`);
  }
  assert(
    assembly.imageDecisionNote.includes(`计划发送 ${planned} 张`) &&
      assembly.trimNote.includes("快照固定"),
    `「${content}」预览明示判断与计划发送数`,
  );
}
// 冲突说法：保守保留并明示。
const conflict = await imagePreview(openAiImage, "gpt-image-2.6-flare", "参考这张图，但不用参考图");
assert(
  conflict.imageEndpoint === "edits" && conflict.imageDecisionNote.includes("保守保留"),
  "用/不用冲突时保守保留参考图并明示",
);
// Gemini 预览：明确不用参考图计划发送 0（不再显示挂载数冒充发送数）。
const geminiPreview = await imagePreview(
  geminiImage, "gemini-nano-banana-3", "不用参考图，竖版画一只猫",
);
assert(
  geminiPreview.imageEndpoint === "native" &&
    geminiPreview.imageReferenceCount === 0 &&
    geminiPreview.imageAttachedCount === 1 &&
    geminiPreview.imageTextOnly === true,
  "Gemini 明确不用参考图预览计划发送 0 张",
);
assert(
  geminiPreview.imageAspectRatio === "4:5" && geminiPreview.imageModel === "gemini-nano-banana-3",
  "Gemini 预览冻结画幅与模型",
);

// ---- 4) 快照完全固定：执行只读快照 ----
const mockCredential = await encryptSecret("mock-key", null);
const enableDirect = (memberId) =>
  sqlite
    .query(
      `UPDATE members SET enabled=1, connection_status='connected',
       api_key_cipher=?, api_key_iv=?, api_key_enc_key=?,
       endpoint_url='https://example.invalid/v1', api_key_endpoint_url='https://example.invalid/v1'
       WHERE id=?`,
    )
    .run(mockCredential.cipher, mockCredential.iv, mockCredential.key, memberId);
const sendImage = async (member, model, content, attachmentIds) => {
  setSelection(member.id, model);
  return Actions.sendMessage.handler(ctx, {
    sessionId, content, targetMemberIds: [member.id], attachmentIds,
    quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "", quotes: [],
    roundKind: "", chainMode: "auto", skillId: null, skillAuto: true,
    clientRequestKey: "", costConfirmed: false, budgetTokens: null,
  });
};
const waitReply = async (messageId, memberId, label) => {
  await waitFor(
    () =>
      row(
        "SELECT id FROM messages WHERE reply_to_id=? AND sender_type='member' AND member_id=?",
        messageId, memberId,
      ) || row("SELECT host_status FROM messages WHERE id=?", messageId)?.host_status === "failed",
    label,
  );
  await new Promise((r) => setTimeout(r, 80));
  return rows("SELECT content FROM messages WHERE reply_to_id=? ORDER BY id", messageId)
    .map((m) => String(m.content))
    .join("\n");
};
// 先不填 Key 发送（进中转队列、快照落库），再改型号选择+删
// 参考图绑定之外的设置，最后填 Key 重试：执行必须用快照的
// Sunburst/high/竖版尺寸/参考图，而不是当前 Flare 选择。
{
  const ref = await upload("快照参考图.png");
  const sent = await sendImage(
    openAiImage, "gpt-image-2.6-sunburst", "@OpenAI生图 按参考图改成夜景，竖版", [ref.id],
  );
  const snapshot = JSON.parse(
    row("SELECT context_snapshot FROM messages WHERE id=?", sent.messageId).context_snapshot,
  )[0];
  assert(snapshot.imageModel === "gpt-image-2.6-sunburst", "快照固定实际模型");
  assert(
    JSON.stringify(snapshot.imageReferenceIds) === JSON.stringify([ref.id]),
    "快照固定参考图 ID 与顺序",
  );
  assert(
    snapshot.imageQuality === "high" && snapshot.imageSize === "1024x1536" &&
      snapshot.imageEndpoint === "edits" && snapshot.imageConfigVersion > 0,
    "快照固定质量/尺寸/接口/配置版本",
  );
  assert(snapshot.assembledText.length > 0, "快照固定最终提示词");
  setSelection(openAiImage.id, "gpt-image-2.6-flare");
  enableDirect(openAiImage.id);
  const before = fetchCalls.length;
  await Actions.retryHostRequest.handler(ctx, { messageId: sent.messageId, viaManager: false });
  await Actions.syncDirect.handler(ctx, {});
  const replyText = await waitReply(sent.messageId, openAiImage.id, "快照执行回复");
  const edits = fetchCalls.slice(before).find((c) => c.url.includes("/images/edits"));
  assert(edits, "快照执行走 images/edits");
  assert(
    edits.bodyText.includes("gpt-image-2.6-sunburst") &&
      edits.bodyText.includes("high") && edits.bodyText.includes("1024x1536"),
    "改了当前选择后执行仍用快照模型/质量/尺寸",
  );
  assert(replyText.includes("参考图 1 张已走 images/edits"), "回执注明参考图已发送");
}
// 快照参考图被删：付费前明确拦截，零生图请求、不换图不纯文字。
{
  sqlite.query("UPDATE members SET api_key_cipher=NULL, api_key_iv=NULL, api_key_enc_key=NULL WHERE id=?").run(openAiImage.id);
  const ref = await upload("将被删的参考图.png");
  const sent = await sendImage(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 按参考图改图", [ref.id],
  );
  sqlite.query("UPDATE attachments SET message_id=NULL WHERE id=?").run(ref.id);
  enableDirect(openAiImage.id);
  const before = fetchCalls.length;
  await Actions.retryHostRequest.handler(ctx, { messageId: sent.messageId, viaManager: false });
  await Actions.syncDirect.handler(ctx, {});
  const replyText = await waitReply(sent.messageId, openAiImage.id, "删图拦截回复");
  assert(
    !fetchCalls.slice(before).some((c) => c.url.includes("/images/")),
    "快照参考图被删时零生图请求",
  );
  assert(
    replyText.includes("付费前拦截") && replyText.includes("没有换用其他图片"),
    "删图拦截原因明确写回（不静默换图/纯文字）",
  );
}
// Gemini 执行读快照：不用参考图就不发 inlineData，画幅随快照。
{
  enableDirect(geminiImage.id);
  const ref = await upload("Gemini参考图.png");
  const before = fetchCalls.length;
  const sent = await sendImage(
    geminiImage, "gemini-nano-banana-3", "@Gemini生图 不用参考图，竖版画一只猫", [ref.id],
  );
  const replyText = await waitReply(sent.messageId, geminiImage.id, "Gemini 快照回复");
  const call = fetchCalls.slice(before).find((c) => c.url.includes(":generateContent"));
  assert(call, "Gemini 模拟请求已发出");
  assert(!call.bodyText.includes("inlineData"), "Gemini 快照不用参考图就不发图");
  assert(call.bodyText.includes('"aspectRatio":"4:5"'), "Gemini 画幅按快照发送");
  assert(replyText.includes("纯文字生成，参考图未发送"), "Gemini 回执注明参考图未发送");
}

// ---- 5) 尺寸降级显示准确 ----
{
  sizeErrorOnce = true;
  const before = fetchCalls.length;
  const sent = await sendImage(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 竖版画一只猫", [],
  );
  const replyText = await waitReply(sent.messageId, openAiImage.id, "尺寸降级回复");
  const gens = fetchCalls.slice(before).filter((c) => c.url.includes("/images/generations"));
  assert(gens.length === 2, "尺寸错误降级方形重试一次");
  assert(
    gens[0].bodyText.includes("1024x1536") && gens[1].bodyText.includes("1024x1024"),
    "先原尺寸后方形尺寸",
  );
  assert(
    replyText.includes("请求尺寸 1024x1024") && replyText.includes("已降级方形重试") &&
      replyText.includes("原目标 1024x1536"),
    "回执显示实际请求尺寸并注明降级与原目标",
  );
  assert(
    !replyText.includes("· 尺寸 1024x1536"),
    "回执不拿最初要求尺寸冒充结果",
  );
}
{
  // 非尺寸 400：不换尺寸重试，避免再付一次费。
  policyReject = true;
  const before = fetchCalls.length;
  const sent = await sendImage(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 竖版画一只狗", [],
  );
  await waitReply(sent.messageId, openAiImage.id, "非尺寸拒绝回复");
  policyReject = false;
  const gens = fetchCalls.slice(before).filter((c) => c.url.includes("/images/generations"));
  assert(gens.length === 1, "非尺寸错误不降级重试");
}

const actionsSource = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
assert(
  !actionsSource.includes("LEGACY_GLOBAL_AGENTS_SEED_HEAD") &&
    !actionsSource.includes("startsWith(legacyHead)"),
  "旧模板前缀识别已移除",
);
console.log(`\n全部 ${passed} 条断言通过`);
