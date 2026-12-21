// 每位 API 模型专属详细版配置专项断言：零付费、不真实派发。
// 内存 SQLite 跑全部迁移，Actions handler 直调，宿主全 mock
// （spawnTask 只计数、特权通道抛错，任何真实上游调用都会暴露）。
// 运行：bun tests/check-detailed-agents.mjs
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions.ts";
import { DETAILED_AGENTS_DOCS } from "../server/src/agentsDetailed.ts";
import { LITE_AGENTS_DOCS, LITE_SOUL_PLACEHOLDER, LITE_MEMORY_PLACEHOLDER } from "../server/src/agentsLite.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};
const migrationFiles = readdirSync(new URL("../drizzle", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
const sqlite = new Database(":memory:");
for (const file of migrationFiles) {
  const sqlText = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
  for (const stmt of sqlText.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
}
const rawDb = drizzle(sqlite);
const db = new Proxy(rawDb, {
  get(target, prop) {
    if (prop === "batch") return async (stmts) => {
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
// DeepSeek 座位在生产是后加的成员（全新库种子里没有），按生产同款补一位。
sqlite.query(`INSERT INTO members (name, role, kind, provider_type, model_name, connection_status, enabled, is_builtin, is_host, color, symbol, sort_order, created_at, updated_at)
  VALUES ('DeepSeek', '推理与代码', 'ai', 'openai_compatible', 'deepseek-flash', 'connected', 1, 0, 0, '#4d6bfe', 'D', 8, ?, ?)`).run(now, now);
sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('详细版配置', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='详细版配置'").id;

// dryRun：六个座位齐全、只报告不落库、注入量为写入后预计口径。
const dry = await Actions.applyDetailedAgentsConfig.handler(ctx, { dryRun: true });
assert(dry.members.length === 6, `dryRun 识别六个 API 座位（实际 ${dry.members.map((m) => m.seatKey).join(",")}）`);
assert(
  ["deepseek", "glm", "openai", "gemini", "openai-image", "gemini-image"]
    .every((key) => dry.members.some((m) => m.seatKey === key)),
  "dryRun 含 DeepSeek/GLM/OpenAI/Gemini/OpenAI生图/Gemini生图",
);
assert(dry.members.every((m) => m.applied.length === 4 && m.skipped.length === 0), "dryRun 每位将写四份");
assert(row("SELECT COUNT(*) AS n FROM agents_config_versions").n === 0, "dryRun 不落库");
for (const m of dry.members) {
  assert(m.memberDocsTokens > 900, `${m.name} 成员四件套预计 token ${m.memberDocsTokens}`);
  assert(m.injectedTokens > 0 && m.summary.includes("v1"), `${m.name} 预计注入 ${m.injectedTokens} token，摘要 ${m.summary}`);
}

// Wang 已编辑过的一份（GLM SOUL）绝不被覆盖。
const glm = dry.members.find((m) => m.seatKey === "glm");
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "member", memberId: glm.memberId, kind: "soul",
  content: "# SOUL.md · GLM\nWang 手写的性格。\n", expectedVersion: 0, append: false,
});

// 正式写入：其余每份 v1 detailed_seed，内容与源码逐字一致。
const applied = await Actions.applyDetailedAgentsConfig.handler(ctx, { dryRun: false });
for (const m of applied.members) {
  const detailed = DETAILED_AGENTS_DOCS[m.seatKey];
  for (const kind of ["identity", "soul", "agents", "memory"]) {
    const cfg = await Actions.getAgentsConfig.handler(ctx, { memberId: m.memberId });
    const doc = cfg.docs.find((d) => d.scope === "member" && d.kind === kind);
    if (m.seatKey === "glm" && kind === "soul") {
      assert(doc.version === 1 && doc.content.includes("Wang 手写的性格"), "GLM 已编辑的 SOUL 不被详细版覆盖");
    } else {
      assert(doc.version === 1 && doc.source === "detailed_seed" && doc.content === detailed[kind],
        `${m.name} ${kind} 已写入详细版 v1 且与源码一致`);
    }
    assert(doc.versions.some((v) => v.version === 0 && v.source === "seed"), `${m.name} ${kind} 模板 v0 保留可回滚`);
  }
}
assert(applied.members.find((m) => m.seatKey === "glm").skipped.length === 1, "报告标明跳过已编辑文档");
const globalCfg = await Actions.getAgentsConfig.handler(ctx, { memberId: null });
assert(globalCfg.docs.every((d) => d.version === 0), "全局 USER/AGENTS 保持现有不动");

// 幂等：重复调用全部跳过，不产生 v2。
const again = await Actions.applyDetailedAgentsConfig.handler(ctx, { dryRun: false });
assert(again.members.every((m) => m.applied.length === 0 && m.skipped.length === 4), "重复调用全部跳过（幂等）");
assert(row("SELECT COUNT(*) AS n FROM agents_config_versions WHERE version > 1").n === 0, "幂等调用不产生新版本");

// 回滚到模板版再回滚回详细版（DeepSeek IDENTITY）。
const ds = applied.members.find((m) => m.seatKey === "deepseek");
const toSeed = await Actions.rollbackAgentsConfig.handler(ctx, {
  scope: "member", memberId: ds.memberId, kind: "identity", toVersion: 0, expectedVersion: 1,
});
const seedDoc = toSeed.docs.find((d) => d.kind === "identity");
assert(seedDoc.version === 2 && seedDoc.source === "restore_seed" && seedDoc.content === seedDoc.seedContent,
  "回滚到模板版生成 v2 且内容为种子模板");
const back = await Actions.rollbackAgentsConfig.handler(ctx, {
  scope: "member", memberId: ds.memberId, kind: "identity", toVersion: 1, expectedVersion: 2,
});
const backDoc = back.docs.find((d) => d.kind === "identity");
assert(backDoc.version === 3 && backDoc.content === DETAILED_AGENTS_DOCS.deepseek.identity,
  "再回滚回详细版 v1 内容");

// 注入顺序与版本摘要（文本座位发送预览，零付费不派发）。
// USER 全局种子为空不注入，先在测试里写一份验证完整顺序。
await Actions.saveAgentsConfig.handler(ctx, {
  scope: "global", memberId: null, kind: "user",
  content: "# USER.md\nWang 偏好简洁。\n", expectedVersion: 0, append: false,
});
const preview = await Actions.getContextPreview.handler(ctx, {
  sessionId, targetMemberIds: [ds.memberId], content: "测试问题",
  attachmentIds: [], quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "",
  quotes: [], skillId: null, skillAuto: true,
});
const assembly = preview.assemblies[0];
const text = assembly.assembledText ?? assembly.systemContext ?? "";
const order = ["IDENTITY.md", "SOUL.md", "USER.md", "AGENTS.md（全局共用）", "AGENTS.md（成员）", "MEMORY.md"]
  .map((label) => text.indexOf(label));
assert(order.every((pos) => pos >= 0) && order.every((pos, i) => i === 0 || pos > order[i - 1]),
  "注入顺序 IDENTITY→SOUL→USER→AGENTS全局→AGENTS成员→MEMORY");
assert(text.includes("工程型推理成员") && text.includes("不支持看图"), "DeepSeek 专属内容进组装");
assert(assembly.agentsConfigSummary.includes("IDENTITY.md v3") && assembly.agentsConfigSummary.includes("MEMORY.md v1"),
  `版本摘要标明详细版版本（实际：${assembly.agentsConfigSummary}）`);
assert(!text.includes("只对 DeepSeek 生效"), "HTML 注释不注入");

// 生图座位：只有 AGENTS 提示词规矩进 prompt，标注 v1。
const img = applied.members.find((m) => m.seatKey === "gemini-image");
const imgPreview = await Actions.getContextPreview.handler(ctx, {
  sessionId, targetMemberIds: [img.memberId], content: "照着参考图换个场景",
  attachmentIds: [], quoteMessageId: null, quoteExcerpt: "", quoteSenderName: "",
  quotes: [], skillId: null, skillAuto: true,
});
const imgAssembly = imgPreview.assemblies[0];
assert(imgAssembly.agentsConfigSummary.includes("v1"), `生图预览标注提示词规矩版本（实际：${imgAssembly.agentsConfigSummary}）`);
assert((imgAssembly.assembledText ?? "").includes("以参考图为唯一人物依据"), "Gemini 生图提示词规矩进 prompt");
assert(!(imgAssembly.assembledText ?? "").includes("参考图与一致性担当"), "生图座位 IDENTITY 不进 prompt");

// 文档文件与当前采用的精简版逐字一致（docs/agents-config/<成员>/）：
// 文本席位 IDENTITY/AGENTS 精简稿、SOUL/MEMORY 占位；生图席位只
// AGENTS 精简稿，其余三份保留详细版作人读说明。详细版机制本身
// （写入/回滚）仍由上面断言覆盖。
for (const [key, detailed] of Object.entries(DETAILED_AGENTS_DOCS)) {
  const lite = LITE_AGENTS_DOCS[key];
  const image = key.endsWith("-image");
  const expected = {
    "IDENTITY.md": image ? detailed.identity : lite.identity,
    "SOUL.md": image ? detailed.soul : LITE_SOUL_PLACEHOLDER,
    "AGENTS.md": lite.agents,
    "MEMORY.md": image ? detailed.memory : LITE_MEMORY_PLACEHOLDER,
  };
  for (const [file, content] of Object.entries(expected)) {
    const onDisk = readFileSync(new URL(`../docs/agents-config/${detailed.dir}/${file}`, import.meta.url), "utf8");
    assert(onDisk === `${content}\n`, `docs/agents-config/${detailed.dir}/${file} 与精简版一致`);
  }
}
assert(spawnCount === 0, "全程零派发、零付费");
console.log(`\n全部 ${passed} 条断言通过`);
