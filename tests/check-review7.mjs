// 第七轮：精简版配置 + 视觉按型号 + OpenAI 生图 quality/参考图
// + 技能触发词瘦身。零付费：内存 SQLite、fetch/特权全 mock，
// 模拟请求断言，不真实调用任何模型/生图 API。
// 运行：bun tests/check-review7.mjs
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
sqlite
  .query("UPDATE members SET model_options=?, selected_model='deepseek-flash' WHERE name='DeepSeek'")
  .run(
    JSON.stringify([
      { modelName: "deepseek-flash", label: "DeepSeek Flash", shortLabel: "Flash", note: "可看图", enabled: true, contextWindowTokens: 256000, visionSupport: "yes", imageQuality: null },
      { modelName: "deepseek-v4-pro", label: "DeepSeek V4 Pro", shortLabel: "V4 Pro", note: "不支持看图", enabled: true, contextWindowTokens: 256000, visionSupport: "no", imageQuality: null },
    ]),
  );
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('第七轮', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='第七轮'").id;
const memberByName = (name) => row("SELECT * FROM members WHERE name=?", name);

// ---- 1) 精简版写入：从详细版 v1 升级、冲突保留、私人行保留 ----
await Actions.applyDetailedAgentsConfig.handler(ctx, { dryRun: false });
const glm = memberByName("智谱 GLM");
const ds = memberByName("DeepSeek");
// Wang 编辑 GLM IDENTITY（冲突保留）+ DeepSeek MEMORY 私人行。
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: glm.id, kind: "identity",
  content: "Wang 手写的 GLM 身份，不许覆盖。", expectedVersion: 1, append: false,
});
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: ds.id, kind: "memory",
  content: `${DETAILED_AGENTS_DOCS.deepseek.memory}\n- 私人记录：DeepSeek 上次把单位写错过，计算要复核单位。`,
  expectedVersion: 1, append: false,
});
// 技能存量：旧版内置行 + 一份 Wang 改过 + 一份删掉。
await Actions.getState.handler(ctx, { sessionId, beforeMessageId: null }).catch(() => null);
for (const legacy of LEGACY_BUILTIN_SKILLS_V1) {
  sqlite
    .query("UPDATE skills SET description=?, triggers=?, instructions=? WHERE name=?")
    .run(legacy.description, JSON.stringify(legacy.triggers), legacy.instructions, legacy.name);
}
sqlite.query("UPDATE skills SET instructions='Wang 改过的润色指令' WHERE name='中文润色'").run();
sqlite.query("DELETE FROM skills WHERE name='数据分析'").run();

const dry = await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: true });
assert(dry.global.applied.length === 2, "dryRun 全局 USER/AGENTS 将写精简版");
assert(dry.members.length === 6, "dryRun 六个席位齐全");
assert(
  row("SELECT COUNT(*) AS n FROM agents_config_versions WHERE source='lite_seed'").n === 0,
  "dryRun 不落库",
);
const lite = await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: false });
assert(lite.global.applied.length === 2, "全局 USER/AGENTS 已写精简版新版本");
const globalCfg = await Actions.getAgentsConfig.handler(ctx, { memberId: null });
assert(
  globalCfg.docs.find((d) => d.kind === "user").content === LITE_GLOBAL_USER &&
    globalCfg.docs.find((d) => d.kind === "agents").content === LITE_GLOBAL_AGENTS,
  "全局文档内容与精简稿逐字一致",
);
for (const m of lite.members) {
  const cfg = await Actions.getAgentsConfig.handler(ctx, { memberId: m.memberId });
  const docOf = (kind) => cfg.docs.find((d) => d.scope === "member" && d.kind === kind);
  const liteDocs = LITE_AGENTS_DOCS[m.seatKey];
  if (m.seatKey.endsWith("-image")) {
    assert(docOf("agents").content === liteDocs.agents, `${m.name} 只改 AGENTS 为精简版`);
    assert(
      docOf("identity").content === DETAILED_AGENTS_DOCS[m.seatKey].identity,
      `${m.name} IDENTITY 保留详细版作说明`,
    );
  } else if (m.seatKey === "glm") {
    assert(docOf("identity").content.includes("Wang 手写"), "GLM 冲突的 Wang 编辑保留不覆盖");
    assert(
      lite.members.find((x) => x.seatKey === "glm").skipped.some((t) => t.includes("全文不一致") && t.includes("保留")),
      "报告标明 GLM IDENTITY 全文不一致保留（第八轮口径）",
    );
    assert(docOf("agents").content === liteDocs.agents, "GLM AGENTS 写精简版");
  } else {
    assert(docOf("identity").content === liteDocs.identity, `${m.name} IDENTITY 精简版`);
    assert(docOf("agents").content === liteDocs.agents, `${m.name} AGENTS 精简版`);
  }
  if (!m.seatKey.endsWith("-image")) {
    assert(docOf("soul").injectedTokens === 0, `${m.name} SOUL 占位零注入`);
  }
  assert(
    Math.abs(m.injectedTokens - m.liteEstimateTokens) <= 90,
    `${m.name} 注入 ${m.injectedTokens} token 与审查估算 ${m.liteEstimateTokens} 对照（GLM 冲突保留身份除外口径）`,
  );
  console.log(`  ${m.name}: 注入 ${m.injectedTokens} / 估算 ${m.liteEstimateTokens} · ${m.summary}`);
}
const dsCfg = await Actions.getAgentsConfig.handler(ctx, { memberId: ds.id });
assert(
  dsCfg.docs.find((d) => d.kind === "memory").content.includes("私人记录：DeepSeek"),
  "DeepSeek MEMORY 私人记录行保留、重复模板行删除",
);
assert(
  !dsCfg.docs.find((d) => d.kind === "memory").content.includes("圆桌背景"),
  "DeepSeek MEMORY 详细版重复内容已删",
);
// 详细版可回滚。
const dsIdentity = dsCfg.docs.find((d) => d.kind === "identity");
const detailedVersion = dsIdentity.versions.find((v) => v.source === "detailed_seed");
assert(detailedVersion, "详细版保留在版本历史");
const rolled = await Actions.rollbackAgentsConfig.handler(ctx, {
  scope: "member", memberId: ds.id, kind: "identity",
  toVersion: detailedVersion.version, expectedVersion: dsIdentity.version,
});
assert(
  rolled.docs.find((d) => d.kind === "identity").content ===
    DETAILED_AGENTS_DOCS.deepseek.identity,
  "可回滚到详细版",
);
await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: false });
// 技能：旧版更新、改过保留、删掉不复活、无同名重复。
assert(lite.skills.applied.includes("生图提示词"), "生图提示词技能原地更新精简版");
assert(
  row("SELECT instructions FROM skills WHERE name='中文润色'").instructions ===
    "Wang 改过的润色指令",
  "Wang 改过的技能保留",
);
assert(!row("SELECT id FROM skills WHERE name='数据分析'"), "删掉的技能不复活");
assert(
  rows("SELECT name, COUNT(*) AS n FROM skills GROUP BY name HAVING n > 1").length === 0,
  "技能无同名重复",
);
const imgSkill = row("SELECT * FROM skills WHERE name='生图提示词'");
assert(
  JSON.parse(imgSkill.triggers).join(",") === "写生图提示词,生成绘图提示词,写出图描述",
  "生图技能触发词为明确短语",
);
// 幂等。
const versionCount = row("SELECT COUNT(*) AS n FROM agents_config_versions").n;
const again = await Actions.applyLiteAgentsConfig.handler(ctx, { dryRun: false });
assert(
  again.global.applied.length === 0 &&
    again.members.every((m) => m.applied.length === 0) &&
    again.skills.applied.length === 0,
  "重复 applyLite 全部跳过（幂等）",
);
assert(
  row("SELECT COUNT(*) AS n FROM agents_config_versions").n === versionCount,
  "幂等调用不产生新版本",
);

// ---- 4) 技能触发与规则瘦身（纯逻辑）----
const skillDefs = BUILTIN_SKILLS.map((s, i) => ({
  ...s, enabled: true, kind: "skill", sortOrder: i,
}));
assert(matchSkill(skillDefs, "帮我优化一下智能体提示词") === null, "「优化智能体提示词」不误触发");
assert(matchSkill(skillDefs, "帮我改一下这个 prompt") === null, "裸 prompt 不误触发");
assert(matchSkill(skillDefs, "写生图提示词：一只猫")?.name === "生图提示词", "明确短语触发正确技能");
assert(matchSkill(skillDefs, "请做代码审查")?.name === "代码审查", "代码审查触发词生效");
for (const key of ["openai-image", "gemini-image"]) {
  const text = LITE_AGENTS_DOCS[key].agents;
  assert(
    !/竖版|手指|五官|真实皮肤|无文字|不要.*[Ll]ogo/.test(text),
    `${key} 精简 AGENTS 无全图固定硬规则`,
  );
}

// ---- 2) 视觉按型号：预览 + 模拟直连请求 ----
const upload = async (filename) =>
  (
    await Actions.uploadAttachment.handler(ctx, {
      sessionId, filename, mimeType: "image/png", dataBase64: PNG_B64,
    })
  ).attachment;
const refImage = await upload("参考图.png");
const setSelection = (memberId, model) =>
  sqlite
    .query("UPDATE sessions SET model_selections=? WHERE id=?")
    .run(JSON.stringify({ [memberId]: model }), sessionId);
const previewFor = async (memberId, content = "看这张图") =>
  (
    await Actions.getContextPreview.handler(ctx, {
      sessionId, targetMemberIds: [memberId], content,
      attachmentIds: [refImage.id], quoteMessageId: null, quoteExcerpt: "",
      quoteSenderName: "", quotes: [], skillId: null, skillAuto: true,
    })
  ).assemblies[0];
for (const [member, model, vision] of [
  [ds, "deepseek-flash", "yes"],
  [ds, "deepseek-v4-pro", "no"],
  [glm, "glm-5.3-flash", "yes"],
  [glm, "glm-5.3", "no"],
]) {
  setSelection(member.id, model);
  const assembly = await previewFor(member.id);
  assert(
    assembly.visionSupport === vision && assembly.visionModel === model,
    `预览 ${model} 视觉判定 ${vision}`,
  );
}
setSelection(ds.id, "deepseek-unknown-x");
const unknownPreview = await previewFor(ds.id);
assert(
  unknownPreview.visionSupport === "unknown" &&
    unknownPreview.visionNote.includes("未登记"),
  "未登记型号保守处理并明示",
);

// 模拟直连：DeepSeek/GLM 各型号图片块发送/拦截。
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
enableDirect(ds.id);
enableDirect(glm.id);
const sendAndWait = async (member, model, content, attachmentIds = null) => {
  if (attachmentIds === null) attachmentIds = [(await upload("参考图.png")).id];
  setSelection(member.id, model);
  const before = fetchCalls.length;
  const sent = await Actions.sendMessage.handler(ctx, {
    sessionId, content, targetMemberIds: [member.id], attachmentIds,
    quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "", quotes: [],
    roundKind: "", chainMode: "auto", skillId: null, skillAuto: true,
    clientRequestKey: "", costConfirmed: false, budgetTokens: null,
  });
  await waitFor(
      () =>
        fetchCalls.length > before ||
        row(
          "SELECT id FROM messages WHERE reply_to_id=? AND sender_type='member' AND member_id=?",
          sent.messageId, member.id,
        ) ||
        row("SELECT host_status FROM messages WHERE id=?", sent.messageId)
          ?.host_status === "failed",
      `${model} 模拟回复`,
    );
  // 给后台派发一点时间把请求记录完整。
  await new Promise((r) => setTimeout(r, 60));
  return { sent, calls: fetchCalls.slice(before) };
};
for (const [member, model, shouldSend] of [
  [ds, "deepseek-flash", true],
  [ds, "deepseek-v4-pro", false],
  [glm, "glm-5.3-flash", true],
  [glm, "glm-5.3", false],
]) {
  const { calls } = await sendAndWait(member, model, `@${member.name} 看这张图评价一下`);
  const chat = calls.find((c) => c.url.includes("/chat/completions"));
  assert(chat, `${model} 模拟直连请求已发出`);
  assert(
    chat.bodyText.includes("image_url") === shouldSend,
    `${model} 图片本体${shouldSend ? "随请求发送" : "被拦截不发送"}`,
  );
  assert(chat.bodyText.includes(model), `${model} 请求用本次型号`);
}

// ---- 3) OpenAI 生图 quality / 参考图 edits / 预检拦截 ----
const openAiImage = row("SELECT * FROM members WHERE provider_type='openai-image'");
enableDirect(openAiImage.id);
// 预览：Sunburst 默认 high 明示成本 + edits；Flare 默认 low。
setSelection(openAiImage.id, "gpt-image-2.6-sunburst");
const sunPreview = await previewFor(openAiImage.id, "按参考图改成夜景");
assert(
  sunPreview.imageQuality === "high" && sunPreview.imageEndpoint === "edits" &&
    sunPreview.imageReferenceCount === 1,
  "Sunburst 预览 quality high + edits + 参考图 1 张",
);
assert(sunPreview.trimNote.includes("成本高于 low"), "预览付费前明示 high 成本影响");
setSelection(openAiImage.id, "gpt-image-2.6-flare");
const flarePreview = await (
  await Actions.getContextPreview.handler(ctx, {
    sessionId, targetMemberIds: [openAiImage.id], content: "画一只猫",
    attachmentIds: [], quoteMessageId: null, quoteExcerpt: "",
    quoteSenderName: "", quotes: [], skillId: null, skillAuto: true,
  })
).assemblies[0];
assert(
  flarePreview.imageQuality === "low" && flarePreview.imageEndpoint === "generations",
  "Flare 无参考图预览 quality low + generations",
);
const draftPreview = await previewFor(openAiImage.id, "草稿快速预览，按参考图来");
assert(draftPreview.imageQuality === "low", "指令「草稿」覆盖 quality 为 low");

// 模拟付费请求：Sunburst + 参考图走 edits multipart 带图与 high。
{
  const { calls } = await sendAndWait(
    openAiImage, "gpt-image-2.6-sunburst", "@OpenAI生图 按参考图改成夜景，竖版",
  );
  const edits = calls.find((c) => c.url.includes("/images/edits"));
  assert(edits, "有参考图走 images/edits");
  assert(
    edits.bodyText.includes("gpt-image-2.6-sunburst") &&
      edits.bodyText.includes("high") &&
      edits.bodyText.includes('filename="') && edits.bodyText.includes(".png"),
    "edits multipart 带型号/quality high/参考图文件",
  );
  assert(
    !calls.some((c) => c.url.includes("/images/generations")),
    "edits 路径不另发 generations",
  );
}
// 无参考图 Flare 走 generations low。
{
  const { calls } = await sendAndWait(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 画一只猫", [],
  );
  const gen = calls.find((c) => c.url.includes("/images/generations"));
  assert(gen && gen.bodyText.includes('"quality":"low"'), "Flare generations quality low");
}
// 参考图读不到：付费前拦截，零生图请求。
{
  const bad = await upload("坏图.png");
  failBlobKeys.add(bad.blobKey);
  const { sent, calls } = await sendAndWait(
    openAiImage, "gpt-image-2.6-sunburst", "@OpenAI生图 按参考图改图", [bad.id],
  );
  assert(
    !calls.some((c) => c.url.includes("/images/")),
    "参考图不可达时付费前拦截、零生图请求",
  );
  await waitFor(
    () =>
      rows("SELECT content FROM messages WHERE reply_to_id=?", sent.messageId).some((m) =>
        String(m.content).includes("付费前拦截"),
      ),
    "拦截原因写回",
  );
  assert(true, "拦截原因如实写回会话");
  failBlobKeys.delete(bad.blobKey);
}
// 参考图超 4 张拦截。
{
  const many = [];
  for (let i = 0; i < 5; i += 1) many.push((await upload(`图${i}.png`)).id);
  const { calls } = await sendAndWait(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 参考这些图", many,
  );
  assert(!calls.some((c) => c.url.includes("/images/")), "参考图超 4 张付费前拦截");
}
// edits 被接口拒绝：不静默降级 generations。
{
  editsShouldFail = true;
  const { calls } = await sendAndWait(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 按参考图改图",
  );
  editsShouldFail = false;
  assert(
    calls.some((c) => c.url.includes("/images/edits")) &&
      !calls.some((c) => c.url.includes("/images/generations")),
    "edits 失败不静默降级纯文字生成",
  );
}
// 明确纯文字：带图也走 generations 并标注。
{
  const { calls } = await sendAndWait(
    openAiImage, "gpt-image-2.6-flare", "@OpenAI生图 纯文字生成一只猫，不用参考图",
  );
  assert(
    calls.some((c) => c.url.includes("/images/generations")) &&
      !calls.some((c) => c.url.includes("/images/edits")),
    "明确纯文字时走 generations",
  );
}
// 短「最终提示词」块提炼：引用成员消息后生图用该短提示词。
{
  sqlite.exec(
    `INSERT INTO messages (session_id, sender_type, sender_name, content, target_member_ids, created_at)
     VALUES (${sessionId}, 'member', 'GLM', '最终提示词：\n\n\`\`\`\n一只橘猫坐在窗边\n\`\`\`', '[]', ${now})`,
  );
  const promptMsg = row("SELECT id FROM messages ORDER BY id DESC LIMIT 1").id;
  setSelection(openAiImage.id, "gpt-image-2.6-flare");
  const assembly = (
    await Actions.getContextPreview.handler(ctx, {
      sessionId, targetMemberIds: [openAiImage.id], content: "按上面的提示词生成",
      attachmentIds: [], quoteMessageId: promptMsg, quoteExcerpt: "最终提示词",
      quoteSenderName: "GLM", quotes: [], skillId: null, skillAuto: true,
    })
  ).assemblies[0];
  assert(
    assembly.assembledText.includes("一只橘猫坐在窗边"),
    "短最终提示词块被提炼为生图 prompt",
  );
}
// 幂等键不含 prompt 哈希（源码口径）+ 旧 claim 同意图拦截在 paidImageCall。
const actionsSource = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
assert(
  actionsSource.includes("幂等键只认意图") && actionsSource.includes("legacyClaim"),
  "付费幂等键去 prompt 哈希且认旧格式 claim",
);
assert(
  !actionsSource.includes("DeepSeek）不要发图") &&
    !actionsSource.includes("visionSupport=unknown（GLM）"),
  "总管中转说明已更新为按型号口径",
);
assert(spawnCount === 0, "全程零总管派发、零真实付费（fetch 全 mock）");
console.log(`\n全部 ${passed} 条断言通过`);
