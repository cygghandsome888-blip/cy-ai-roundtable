// Actions for the AI roundtable space.
//
// The space holds multiple independent sessions (conversations): each has
// its own title, messages and context, while the member roster is global
// and shared. Messages that predate multi-session support are filed into
// a default 「圆桌群聊」 session on first load, so nothing is lost.
//
// Three Muse seats sit at the table. Muse 总管 (account
// cyggzhenshuai, this account) hosts in-space and replies directly.
// Muse 执行一号 (liangzaizhenshuai) and Muse 执行二号
// (xiaocaozhenshuai) are NOT online in this space: they are reached
// through the user's own Muse Hub. When a user message calls any of the
// three (by @-mention or the 叫谁回 picker; no pick defaults to the
// host), the message enters the dispatch queue (host_status "pending",
// target_member_ids naming who was called) and the manager agent is
// notified via ctx.agent.spawnTask. The manager reads the queue with
// listPendingMessages (each item carries its target members, sessionId,
// session title and that session's context), replies for itself with
// postHostMessage, forwards executor tasks through the Hub and writes
// each executor's real reply back under that member's identity with
// postMemberMessage. Calling only the host also lets the manager split
// the task between the two executors via the Hub.
//
// External model members whose connectionStatus is "connected" (DeepSeek,
// 智谱 GLM, OpenAI, Gemini and the two image seats) have two routes:
//  - API 直连： a seat whose API key the user entered once in the console
//    (AES-GCM encrypted server-side, never echoed, bound to the endpoint
//    it was saved for) is called directly by this backend — parallel
//    calls, thinking on / reasoning effort high by default, reply posted
//    as that member the moment it lands. No manager round-trip.
//  - 总管中转 (fallback): a seat without a saved key rides the dispatch
//    queue; the manager calls its real API through the registered secure
//    connector and writes the genuine reply back with postMemberMessage.
// A direct failure is reported honestly and the user can one-click
// re-route that message through the manager. A queued message only
// becomes "replied" once every called reachable member has answered.
// Pending seats never get fabricated replies: calling them stores the
// message and adds an honest system note.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull, isNotNull, gt, like, lt, ne, or, sql } from "drizzle-orm";
import {
connectHub,
decryptSecret,
decryptSecretSmart,
disconnectHub,
encryptSecret,
ensureGeneralChannelId,
ensureHubctlInstalled,
fetchHubMedia,
probeHubMediaUpload,
hubCall,
hubConfigured,
hubMediaTicketUrl,
mintHubDownloadTicket,
HOST_KEY_MARKER,
HubError,
SecretDecryptError,
HUB_DEFAULT_BASE_URL,
listHubAgents,
listHubAgentsCached,
loadHubConfig,
noteHubError,
touchHubSync,
uploadHubMedia,
type HubAgent,
type HubChannel,
type HubMessage,
} from "./hub";
import { privileged } from "@space/privileged";
import { KNOWN_VIDEO_POSTERS } from "./posters";
import {
formatBraveResults,
formatTavilyResults,
htmlToText,
parseToolCalls,
runAgentLoop,
toolDefinitions,
toolLabel,
toolSystemNote,
ToolsUnsupportedError,
type ModelTurn,
type ToolCallRequest,
type ToolStep,
} from "./agentTools";
import { extractPdfText } from "./pdfText";
import {
BUILTIN_SKILLS,
matchSkill,
parseSkillTriggers,
skillSystemText,
} from "./skills";
import {
convertUnit,
dateCalc,
evaluateExpression,
formatExchangeRate,
formatNumber,
formatTranslate,
formatWeather,
normalizeCurrency,
} from "./commonTools";
import * as schema from "./schema";
import type { BatchItem } from "drizzle-orm/batch";

// 后台推进失败不再静默吞错：记日志（带环节名）后返回兜底值，
// 排查断续问题时能看到是哪一环在持续失败。
function backgroundError<T>(label: string, fallback: T) {
  return (error: unknown): T => {
    console.error(`[roundtable] ${label} 失败`, error);
    return fallback;
  };
}

type MemberRow = typeof schema.members.$inferSelect;
type MessageRow = typeof schema.messages.$inferSelect;
// 多引用：一条用户消息可引用多条/多段（整条或划选），上限 8 条，
// 输入框逐个删、消息上逐个挂、上下文带全部原文+图片、预览可见。
type QuoteRef = { messageId: number; senderName: string; excerpt: string };
const MAX_QUOTES = 8;
const quoteRefSchema = z.object({
  messageId: z.number().int().positive(),
  senderName: z.string().trim().max(60).default(""),
  excerpt: z.string().trim().max(1000).default(""),
});
type SkillRow = typeof schema.skills.$inferSelect;
type SessionRow = typeof schema.sessions.$inferSelect;
type ApprovalRow = typeof schema.approvals.$inferSelect;
type TaskRow = typeof schema.tasks.$inferSelect;

const providerTypeSchema = z.enum([
  "muse",
  "gemini",
  "groq",
  "zhipu",
  "openai_compatible",
  "openai-image",
  "gemini-image",
  "other",
  "user",
]);
const connectionStatusSchema = z.enum(["connected", "hub", "pending"]);
const hostStatusSchema = z.enum(["pending", "processing", "replied", "failed", "cancelled"]);

const modelOptionSchema = z.object({
  modelName: z.string(),
  label: z.string(),
  shortLabel: z.string(),
  note: z.string(),
  enabled: z.boolean(),
  // 登记的上下文窗口（token）：圆环/压缩触发/超窗保护按它算。
  // 没登记时按厂商/模型名给保守默认值（contextWindowOf），
  // 可经 setMemberModelOptions 按模型改。
  contextWindowTokens: z.number().int().positive().nullable().default(null),
});

const memberSchema = z.object({
  id: z.number(),
  name: z.string(),
  role: z.string(),
  kind: z.enum(["ai", "user"]),
  // image = 生图座位（OpenAI 生图 / Gemini 生图）：叫它就是生图请求，
  // 总管生成图片后以该成员身份把图片发回会话；chat = 普通对话座位。
  requestKind: z.enum(["chat", "image"]),
  // 视觉支持：yes 本体随请求发送 / no 不发图并诚实标注 / unknown
  // 先按多模态发送、被拒降级标注。DeepSeek 文本 API 为 no。
  visionSupport: z.enum(["yes", "no", "unknown"]),
  providerType: providerTypeSchema,
  modelName: z.string(),
  modelOptions: z.array(modelOptionSchema),
  selectedModel: z.string(),
  hidden: z.boolean(),
  mergedIntoId: z.number().nullable(),
  accountName: z.string().nullable(),
  endpointUrl: z.string().nullable(),
  connectionStatus: connectionStatusSchema,
  enabled: z.boolean(),
  isBuiltin: z.boolean(),
  isHost: z.boolean(),
  soulText: z.string(),
  soulSyncStatus: z.enum(["local", "pending", "synced"]),
  // 成员身份文档（Markdown，存 DB，指挥台可编辑/恢复默认）；
  // isDefault=true 为自动生成版（随名/角色/名单刷新）。
  identityDoc: z.string(),
  identityDocIsDefault: z.boolean(),
  identityDocUpdatedAt: z.string().nullable(),
  quotaText: z.string().nullable(),
  hubStatusText: z.string().nullable(),
  syncedAt: z.string().nullable(),
  // API 直连状态（只暴露状态，Key 本体永不下发）：apiKeySaved=已填过
  // Key；apiDirect=Key 可用且接口地址未变，@它走后端直连；否则走
  // 总管中转。apiReasoningEffort 是直连推理程度，默认 high。
  apiKeySaved: z.boolean(),
  apiDirect: z.boolean(),
  // 已保存密文是宿主密钥孤儿（解不开）：apiDirect 必为 false，
  // 界面据此提示在指挥台重新填一次 Key 恢复直连。
  apiCredentialBroken: z.boolean(),
  apiReasoningEffort: z.enum(["low", "medium", "high"]),
  apiDirectLastOkAt: z.string().nullable(),
  apiDirectLastError: z.string().nullable(),
  // 直连健康（真实调用结果）：最近/平均耗时、成功失败计数、最近失败。
  apiDirectLastMs: z.number().nullable(),
  apiDirectAvgMs: z.number().nullable(),
  apiDirectSuccessCount: z.number(),
  apiDirectFailCount: z.number(),
  apiDirectLastFailAt: z.string().nullable(),
  // 当前所选模型的登记上下文窗口（生图座位为 null）与估算校准
  // 系数/样本数（真实 usage 回校，样本 0 = 还没校准过）。
  contextWindowTokens: z.number().nullable(),
  usageCalibration: z.number(),
  usageCalibrationSamples: z.number(),
  color: z.string(),
  symbol: z.string(),
  sortOrder: z.number(),
});

const sessionSchema = z.object({
  id: z.number(),
  title: z.string(),
  directMemberId: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastMessagePreview: z.string(),
  lastMessageAt: z.string().nullable(),
  messageCount: z.number(),
  pendingHostCount: z.number(),
  // 分支来源（左侧列表标「分支 · 来自 X」）；非分支为 null。
  forkedFromSessionId: z.number().nullable(),
  forkedFromTitle: z.string().nullable(),
  pinned: z.boolean(),
  archived: z.boolean(),
  draftText: z.string(),
  draftTargetIds: z.array(z.number()),
  draftRevision: z.number().default(0),
  costBudgetTokens: z.number().nullable().default(null),
  planModeEnabled: z.boolean().default(false),
  debateEnabled: z.boolean(),
  // 联网/工具开关（默认关、按会话记住）：开启后外部文本座位
  // 自主调用只读工具（联网搜索/读网页/时间/查历史），上限 6 步。
  toolsEnabled: z.boolean().default(false),
  templateName: z.string(),
  // 会话累计真实用量（只统计 API 真实返回的 usage）。
  usageInputTokens: z.number(),
  usageOutputTokens: z.number(),
  usageTotalTokens: z.number(),
});

const contextMessageSchema = z.object({
  senderName: z.string(),
  senderType: z.enum(["user", "member", "system"]),
  content: z.string(),
  createdAt: z.string(),
});

// 上下文管理：发送范围与一次组装的结果。assembledText 是实际发给
// 外部模型的完整文本（置顶 + 摘要 + 原文 + 当前问题原文），总管
// 原样用作 API 的 user 内容，不先总结、不改写用户问题。
const contextScopeSchema = z.enum(["full", "member", "question"]);
type ContextScope = z.infer<typeof contextScopeSchema>;

const attachmentSchema = z.object({
  id: z.number(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  kind: z.enum(["image", "text", "file"]),
  blobKey: z.string(),
  url: z.string(),
  // 文本类与 PDF 提取的正文（截断后）；提取不到为空，不假装读过。
  textContent: z.string(),
  origin: z.string(),
  hasExtractedText: z.boolean(),
  // 附件落库时间（旧快照没有，默认空）：blobRead 同尺寸消歧用。
  createdAt: z.string().default(""),
  // 视频首帧海报图 URL（还没生成过为空）：打开即见缩略图。
  posterUrl: z.string().default(""),
});

const assembledContextSchema = z.object({
  memberId: z.number().nullable(),
  memberName: z.string(),
  contextScope: contextScopeSchema,
  pinnedContext: z.string(),
  contextSummary: z.string(),
  summaryUpToMessageId: z.number().nullable(),
  contextMessages: z.array(
    contextMessageSchema.extend({
      id: z.number(),
      memberId: z.number().nullable(),
      // 渲染后的整行（发送者 + 引用行 + 正文 + 附件块），原生
      // 多轮发送时作该条 role 的内容；旧快照为空时回退正文。
      text: z.string().default(""),
    }),
  ),
  messageCount: z.number(),
  summaryChars: z.number(),
  pinnedChars: z.number(),
  estimatedTokens: z.number(),
  assembledText: z.string(),
  attachments: z.array(attachmentSchema),
  // 当前问题引用的消息（出处 + 摘录），发送预览里单独标明；
  // assembledText 里也以引用块形式包含。旧快照没有此字段时为 null。
  quote: z
    .object({
      messageId: z.number(),
      senderName: z.string(),
      excerpt: z.string(),
      // 被引用消息全文（Codex 式引用：不只给 300 字摘录，原文
      // 整条带上，超长截取并标注）；旧快照没有时为空。
      fullText: z.string().default(""),
    })
    .nullable()
    .default(null),
  // 多引用全部条目（quote 为第一条的镜像，旧快照只有 quote 时
  // 此处为空，预览回退显示 quote）。
  quotes: z
    .array(
      z.object({
        messageId: z.number(),
        senderName: z.string(),
        excerpt: z.string(),
        fullText: z.string().default(""),
      }),
    )
    .default([]),
  // 这份组装走哪条路：api = 外部模型 API（直连或总管中转）；
  // hub = 经 Hub 派发给 Muse 座位，assembledText 就是实际发进
  // Hub 频道的全文。trimNote 标明 Hub 长度上限裁剪了什么（没裁
  // 为空），发送预览里如实显示。
  route: z.enum(["api", "hub"]).default("api"),
  trimNote: z.string().default(""),
  // 全局圆桌背景（跨会话注入）与本次回读补入的旧消息 id、旧消息
  // 索引条数；发送预览如实显示，旧快照没有时为默认空。
  globalContext: z.string().default(""),
  globalChars: z.number().default(0),
  recallMessageIds: z.array(z.number()).default([]),
  recallText: z.string().default(""),
  indexText: z.string().default(""),
  indexCount: z.number().default(0),
  // 该成员所选模型的登记窗口与校准后估算（真实 usage 回校系数
  // 乘原始估算）；超窗保护与圆环按校准值/窗口判断。
  windowTokens: z.number().nullable().default(null),
  calibratedEstimatedTokens: z.number().default(0),
  // 原生多轮组装材料：systemContext 进 system（全局+置顶+摘要+
  // 回读+索引），contextMessages 按 role 发历史，currentText 是
  // 当前问题渲染块（引用+原文+附件说明）单独作最后一条 user。
  systemContext: z.string().default(""),
  currentText: z.string().default(""),
  currentAttachmentIds: z.array(z.number()).default([]),
  nativeRoleCount: z.number().default(0),
  // 本次组装加载的技能包（外部文本座位才有；指令全文在
  // systemContext 的「技能包：X」块里）。旧快照没有时为空。
  skillId: z.number().nullable().default(null),
  skillName: z.string().default(""),
  // Hub 增量派发模式（仅 Hub 组装）：incremental=只发水位后新增
  // +当前问题；background=首次/切换会话/摘要或频道变化时发精简
  // 背景；空=全文或阶梯降级（精简/仅问题）。预览据此显示实际
  // 发送量，派发成功后据此推进该成员的已派发水位。
  hubDispatchMode: z
    .enum(["", "background", "incremental"])
    .default(""),
  hubSinceMessageId: z.number().nullable().default(null),
  // 身份文档注入方式：full=本次完整带上（外部座位每次、Muse
  // 成员每会话首次/文档变更后）；omitted=Muse 增量派发不重复；
  // minimal=Hub 仅问题档一句话提醒；空=生图座位/通用组装不带。
  // hash 为文档内容哈希，Hub 派发真发成功后据此记已送达。
  identityDocMode: z
    .enum(["", "full", "omitted", "minimal"])
    .default(""),
  identityDocHash: z.string().default(""),
  identityDocChars: z.number().default(0),
  // 单独模型上下文账本组装（2026-12-20 Wang 要求提前接管）：
  // ledger=身份文档+背景/置顶+摘要+该成员预算内最近原文（增量
  // 尾巴）+旧消息索引/回读+引用全文；legacy=旧组装（摘要后全部
  // 原文），一键回滚时用。空=旧快照/生图座位。
  assemblyMode: z.enum(["", "ledger", "legacy"]).default(""),
  ledgerBudgetTokens: z.number().nullable().default(null),
  ledgerOmittedCount: z.number().default(0),
  ledgerOmittedUpToMessageId: z.number().nullable().default(null),
  sharedExceptions: z.array(z.string()).default([]),
  estimatedOutputTokens: z.number().default(0),
  reservedTokens: z.number().default(0),
});

const contextInfoSchema = z.object({
  sessionId: z.number(),
  contextScope: contextScopeSchema,
  pinnedContext: z.string(),
  contextSummary: z.string(),
  summaryUpToMessageId: z.number().nullable(),
  summaryUpdatedAt: z.string().nullable(),
  summaryStatus: z.enum(["none", "pending", "ready"]),
  warnTokens: z.number(),
  compactTokens: z.number(),
  // 会话全部非系统消息的条数与估算 token（原始历史量级）。
  messageCount: z.number(),
  historyEstimatedTokens: z.number(),
  // 按当前范围/摘要实际组装一次会发的估算 token 与原文条数。
  assembledEstimatedTokens: z.number(),
  assembledMessageCount: z.number(),
  summaryEstimatedTokens: z.number(),
  pinnedEstimatedTokens: z.number(),
  level: z.enum(["ok", "warn", "compact"]),
  needsCompaction: z.boolean(),
  // 全局圆桌背景（跨会话）、待回读旧消息、摘要版本与校准信息；
  // minWindowTokens 是已接入外部文本座位所选模型的最小登记窗口，
  // 圆环与压缩触发的叠加保护按它算（阈值本身不改）。
  globalContext: z.string().default(""),
  globalEstimatedTokens: z.number().default(0),
  recallMessageIds: z.array(z.number()).default([]),
  summaryVersion: z.number().default(0),
  calibrationFactor: z.number().default(1),
  calibrationSamples: z.number().default(0),
  calibratedAssembledTokens: z.number().default(0),
  minWindowTokens: z.number().nullable().default(null),
  minWindowLabel: z.string().default(""),
  // 组装构成（未校准估算，面板明示、与圆环同一组装）：对话原文段、
  // 旧消息索引、待回读原文、附件（图片约 1000/张、未提取文件约
  // 200/个，与 assembleContext 同一算法）。摘要/置顶/圆桌背景用
  // 上面的 summary/pinned/globalEstimatedTokens。各段之和与
  // assembledEstimatedTokens 差组装标题等少量包装文字。
  assembledOriginalTokens: z.number().default(0),
  assembledIndexTokens: z.number().default(0),
  assembledRecallTokens: z.number().default(0),
  assembledAttachmentTokens: z.number().default(0),
  assembledAttachmentCount: z.number().default(0),
  assembledIdentityTokens: z.number().default(0),
  // 当前组装模式（ledger=单独上下文账本已接管 / legacy=已回滚
  // 旧组装）与账本组装省略的更早原文条数（由摘要+索引覆盖）。
  assemblyMode: z.enum(["ledger", "legacy"]).default("ledger"),
  ledgerOmittedCount: z.number().default(0),
});

const toolStepSchema = z.object({
  step: z.number(),
  tool: z.string(),
  argsSummary: z.string(),
  resultSummary: z.string(),
  durationMs: z.number(),
  ok: z.boolean(),
});

const messageSchema = z.object({
  id: z.number(),
  sessionId: z.number().nullable(),
  senderType: z.enum(["user", "member", "system"]),
  memberId: z.number().nullable(),
  senderName: z.string(),
  senderModel: z.string(),
  content: z.string(),
  targetMemberIds: z.array(z.number()),
  revision: z.number().default(1),
  hostStatus: hostStatusSchema.nullable(),
  replyToId: z.number().nullable(),
  // 引用回复：被引用消息 id（点击跳回高亮）、发送者名与摘录快照。
  quoteMessageId: z.number().nullable(),
  quoteSenderName: z.string(),
  quoteExcerpt: z.string(),
  // 多引用全部条目（上面三列为第一条镜像）；历史消息由单引用列合成。
  quotes: z
    .array(
      z.object({
        messageId: z.number(),
        senderName: z.string(),
        excerpt: z.string(),
      }),
    )
    .default([]),
  contextScope: contextScopeSchema,
  contextEstimatedTokens: z.number().nullable(),
  hasContextPreview: z.boolean(),
  // 旧版本（编辑/重新生成后被替换）：界面折叠展示，不进上下文。
  superseded: z.boolean(),
  editCount: z.number(),
  // 这条用户消息里走 API 直连的座位及各自派发状态（pending 等待
  // 认领 / processing 调用中 / done 已回 / failed 直连失败可改走
  // 总管中转 / relayed 已改走总管）。非直连消息为空数组。
  directTargets: z.array(
    z.object({
      memberId: z.number(),
      status: z.enum(["pending", "processing", "done", "failed", "relayed", "cancelled"]),
      error: z.string().nullable(),
      // 流式增量（直连进行中）：已收到的正文/思考与阶段。
      partialContent: z.string(),
      reasoningContent: z.string(),
      stage: z.string(),
      // 工具调用进行中的轨迹（等待行实时显示已调步数）。
      toolTrace: z.array(toolStepSchema).default([]),
    }),
  ),
  // 这条用户消息里走 Hub 的 Muse 座位及各自最新派发状态。
  // failureKind 区分失败性质，界面文案据此说实话：generation =
  // 已送达 Hub 但对方生成失败（MuseDirectError 等）、timeout =
  // 已送达但超时没回、send = 没能发到 Hub、stopped = 用户停止
  // 等待。以前界面一律写「没能发到 Hub」，与失败说明自相矛盾。
  hubTargets: z.array(
    z.object({
      memberId: z.number(),
      status: z.enum(["pending", "processing", "done", "failed", "cancelled"]),
      failureKind: z.enum(["", "generation", "timeout", "send", "stopped"]),
    }),
  ).default([]),
  usageInputTokens: z.number().nullable(),
  usageOutputTokens: z.number().nullable(),
  usageTotalTokens: z.number().nullable(),
  durationMs: z.number().nullable(),
  // 回复耗时拆分（派发等待 vs 模型生成）：直连=派发记录→开始
  // 调用 / 调用耗时；Hub=消息落库→发进 Hub / 发进→回复落地。
  dispatchWaitMs: z.number().nullable(),
  generationMs: z.number().nullable(),
  route: z.string(),
  reasoningText: z.string(),
  roundKind: z.string(),
  picked: z.boolean(),
  // 发送时工具开关快照（用户消息）与工具轨迹（成员回复，
  // 可折叠查看每一步）；没开工具时为空。
  toolsEnabled: z.boolean().default(false),
  toolTrace: z.array(toolStepSchema).default([]),
  // 发送时实际加载的技能包名（用户消息；没加载为空串）。
  skillName: z.string().default(""),
  attachments: z.array(attachmentSchema),
  createdAt: z.string(),
});

// Skills 技能包对外形状：kind=skill 是做事方法（触发词自动
// 匹配或 /skill 指定，指令注入外部文本座位 system）；
// kind=pipeline 是存下的接力模板（复用时填回输入框）。
const skillSchema = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string(),
  triggers: z.array(z.string()),
  instructions: z.string(),
  kind: z.enum(["skill", "pipeline"]),
  pipelineTemplate: z.string(),
  enabled: z.boolean(),
  isBuiltin: z.boolean(),
  sortOrder: z.number(),
});

const approvalSchema = z.object({
  id: z.number(),
  title: z.string(),
  detail: z.string(),
  memberId: z.number().nullable(),
  hubInteractionId: z.number().nullable(),
  memberName: z.string().nullable(),
  status: z.enum(["pending", "approved", "rejected"]),
  decisionNote: z.string(),
  relayStatus: z.enum(["none", "pending", "relayed"]),
  decisionId: z.string().nullable().default(null),
  decisionSyncStatus: z.enum(["none", "pending", "syncing", "synced", "failed", "unknown"]).default("none"),
  decisionSyncError: z.string().nullable().default(null),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});

const taskSchema = z.object({
  id: z.number(),
  title: z.string(),
  detail: z.string(),
  assigneeMemberId: z.number().nullable(),
  hubTaskId: z.number().nullable(),
  assigneeName: z.string().nullable(),
  status: z.enum(["todo", "doing", "done"]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// 右侧面板「活动」流的一条真实事件：用户派发、成员回复、审批申请/
// 决定、任务状态变化，全部从现有表派生，不单独存表、不编造。
const activitySchema = z.object({
  id: z.string(),
  kind: z.enum(["dispatch", "reply", "approval", "task", "fork"]),
  title: z.string(),
  subtitle: z.string(),
  memberId: z.number().nullable(),
  sessionId: z.number().nullable(),
  sessionTitle: z.string().nullable(),
  createdAt: z.string(),
});

const hubStatusSchema = z.object({
  configured: z.boolean(),
  baseUrl: z.string(),
  username: z.string(),
  lastOkAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
});


const executionSchema = z.object({
  id: z.number(), userMessageId: z.number(), sessionId: z.number(), memberId: z.number(),
  memberName: z.string(), revision: z.number(), attempt: z.number(), route: z.string(),
  status: z.enum(["pending", "processing", "replied", "failed", "cancelled", "superseded"]),
  replyMessageId: z.number().nullable(), error: z.string().nullable(),
  estimatedInputTokens: z.number(), reservedTokens: z.number(),
  actualTotalTokens: z.number().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
const planStepSchema = z.object({
  id: z.number(), planId: z.number(), stepIndex: z.number(), title: z.string(),
  instruction: z.string(), memberIds: z.array(z.number()), memberNames: z.array(z.string()),
  toolsEnabled: z.boolean(), expectedOutput: z.string(), estimatedTokens: z.number(),
  status: z.enum(["draft", "pending", "running", "done", "failed", "cancelled", "skipped"]),
  userMessageId: z.number().nullable(), replyMessageId: z.number().nullable(), error: z.string().nullable(),
});
const planSchema = z.object({
  id: z.number(), sessionId: z.number(), title: z.string(), goal: z.string(),
  status: z.enum(["draft", "awaiting_confirmation", "running", "paused", "done", "failed", "cancelled"]),
  sourceContent: z.string(), budgetTokens: z.number().nullable(),
  reservedTokens: z.number(), actualTokens: z.number(), chainId: z.number().nullable(),
  steps: z.array(planStepSchema), createdAt: z.string(), updatedAt: z.string(),
});
const checkpointSchema = z.object({
  id: z.number(), sessionId: z.number(), title: z.string(), note: z.string(),
  messageId: z.number().nullable(), summaryVersion: z.number().nullable(),
  summaryUpToMessageId: z.number().nullable(), planId: z.number().nullable(),
  evidenceMessageIds: z.array(z.number()), createdAt: z.string(),
  hasSummary: z.boolean(),
});
const timelineSchema = z.object({
  id: z.string(), kind: z.enum(["execution", "chain", "discussion", "approval", "plan", "checkpoint", "queued"]),
  title: z.string(), subtitle: z.string(), status: z.string(),
  memberId: z.number().nullable(), messageId: z.number().nullable(),
  sessionId: z.number(), createdAt: z.string(), updatedAt: z.string(),
  reservedTokens: z.number().default(0), actualTokens: z.number().nullable().default(null),
});

const memberInputSchema = z.object({
  name: z.string().trim().min(1, "请填写成员名称").max(40),
  role: z.string().trim().max(60).default(""),
  providerType: providerTypeSchema.default("other"),
  modelName: z.string().trim().max(120).default(""),
  endpointUrl: z.string().trim().max(500).nullable().default(null),
  connectionStatus: connectionStatusSchema.default("pending"),
  enabled: z.boolean().default(true),
});

const AVATAR_COLORS = [
  "#e11d63",
  "#2563eb",
  "#d97706",
  "#0d9488",
  "#7c3aed",
  "#db2777",
  "#0891b2",
  "#65a30d",
  "#ea580c",
  "#4f46e5",
];

// The three Muse seats. The host is this account; the two executors are
// the user's other Muse accounts, reached only via Muse Hub relay —
// their connectionStatus "hub" is what the UI shows as 经 Hub 转发，
// never as online.
const CLAUDE_SEATS = [
  {
    name: "Muse 总管",
    role: "主持人",
    accountName: "cyggzhenshuai",
    connectionStatus: "connected" as const,
    isHost: true,
    color: "#a85b3f",
    symbol: "总",
    sortOrder: 0,
  },
  {
    name: "Muse 执行一号",
    role: "执行一号",
    accountName: "liangzaizhenshuai",
    connectionStatus: "hub" as const,
    isHost: false,
    color: "#8a6d5c",
    symbol: "一",
    sortOrder: 1,
  },
  {
    name: "Muse 执行二号",
    role: "执行二号",
    accountName: "xiaocaozhenshuai",
    connectionStatus: "hub" as const,
    isHost: false,
    color: "#7d6a8a",
    symbol: "二",
    sortOrder: 2,
  },
];

const INITIAL_MEMBERS = [
  ...CLAUDE_SEATS.map((seat) => ({
    name: seat.name,
    role: seat.role,
    kind: "ai" as const,
    providerType: "muse" as const,
    modelName: "",
    accountName: seat.accountName,
    endpointUrl: null,
    connectionStatus: seat.connectionStatus,
    enabled: true,
    isBuiltin: true,
    isHost: seat.isHost,
    color: seat.color,
    symbol: seat.symbol,
    sortOrder: seat.sortOrder,
  })),
  {
    name: "Gemini",
    role: "查资料",
    kind: "ai" as const,
    providerType: "gemini" as const,
    modelName: "",
    accountName: null,
    endpointUrl: null,
    connectionStatus: "pending" as const,
    enabled: true,
    isBuiltin: true,
    isHost: false,
    color: "#5d7590",
    symbol: "G",
    sortOrder: 3,
  },
  {
    name: "智谱 GLM",
    role: "中文担当",
    kind: "ai" as const,
    providerType: "zhipu" as const,
    modelName: "",
    accountName: null,
    endpointUrl: null,
    connectionStatus: "pending" as const,
    enabled: true,
    isBuiltin: true,
    isHost: false,
    color: "#5e7a6a",
    symbol: "智",
    sortOrder: 5,
  },
  {
    name: "Wang",
    role: "你",
    kind: "user" as const,
    providerType: "user" as const,
    modelName: "",
    accountName: null,
    endpointUrl: null,
    connectionStatus: "connected" as const,
    enabled: true,
    isBuiltin: true,
    isHost: false,
    color: "#44403a",
    symbol: "W",
    sortOrder: 6,
  },
];

// Known selectable model sets, seeded onto their seats by
// reconcileModelSeats. The mechanism is generic (any member can carry
// modelOptions, settable via setMemberModelOptions); these are the
// connected external models whose relay/API really serves both models.
type ModelOption = z.infer<typeof modelOptionSchema>;
const GLM_MODEL_OPTIONS: ModelOption[] = [
  {
    modelName: "glm-5.3-flash",
    label: "GLM-5.3-Flash",
    shortLabel: "5.3-Flash",
    note: "日常跑量 · 便宜",
    enabled: true,
    contextWindowTokens: 256_000,
  },
  {
    modelName: "glm-5.3",
    label: "GLM-5.3",
    shortLabel: "5.3",
    note: "旗舰 · 难题攻坚",
    enabled: true,
    contextWindowTokens: 256_000,
  },
];
const OPENAI_MODEL_OPTIONS: ModelOption[] = [
  {
    modelName: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    shortLabel: "6.2 Sol",
    note: "日常主力 · 便宜",
    enabled: true,
    contextWindowTokens: 400_000,
  },
  {
    modelName: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    shortLabel: "6.3 Astra",
    note: "旗舰 · 难题攻坚",
    enabled: true,
    contextWindowTokens: 400_000,
  },
];
// The two image seats (verified through the CodexAuv relay with
// separate keys: custom.codexauv-openai-image /
// custom.codexauv-gemini-image). Distinct seats from the OpenAI /
// Gemini text seats — same vendor, different job, never merged.
const OPENAI_IMAGE_MODEL_OPTIONS: ModelOption[] = [
  {
    modelName: "gpt-image-2.6-flare",
    label: "GPT Image 2.6 Flare",
    shortLabel: "2.6 Flare",
    note: "快速出图 · 默认",
    enabled: true,
    contextWindowTokens: null,
  },
  {
    modelName: "gpt-image-2.6-sunburst",
    label: "GPT Image 2.6 Sunburst",
    shortLabel: "2.6 Sunburst",
    note: "精细 · 慢工细活",
    enabled: true,
    contextWindowTokens: null,
  },
];
const GEMINI_IMAGE_MODEL_OPTIONS: ModelOption[] = [
  {
    modelName: "gemini-nano-banana-3",
    label: "Nano Banana 3",
    shortLabel: "Banana 3",
    note: "最新 · 默认",
    enabled: true,
    contextWindowTokens: null,
  },
  {
    modelName: "gemini-nano-banana-2.1",
    label: "Nano Banana 2.1",
    shortLabel: "Banana 2.1",
    note: "上一代",
    enabled: true,
    contextWindowTokens: null,
  },
];
const DEEPSEEK_MODEL_OPTIONS: ModelOption[] = [
  {
    modelName: "deepseek-flash",
    label: "DeepSeek-Flash",
    shortLabel: "Flash",
    note: "日常跑量 · 便宜",
    enabled: true,
    contextWindowTokens: 256_000,
  },
  {
    modelName: "deepseek-v4-pro",
    label: "DeepSeek-V4-Pro",
    shortLabel: "V4 Pro",
    note: "旗舰 · 难题攻坚",
    enabled: true,
    contextWindowTokens: 256_000,
  },
];

const WELCOME_MESSAGE =
  "欢迎来到 AI 圆桌空间。Muse 总管（cyggzhenshuai）主持并在线接话；Muse 执行一号（liangzaizhenshuai）和执行二号（xiaocaozhenshuai）经 Muse Hub 转发派活；Gemini、智谱 GLM 先留作待接入位，之后还可以继续添加其他成员。";

const DEFAULT_SESSION_TITLE = "圆桌群聊";

// Guarantee at least one session exists and file any pre-multi-session
// messages (session_id null) into the oldest session — the default
// 「圆桌群聊」 created here on the first load after the upgrade.
async function ensureSessions(ctx: Ctx): Promise<SessionRow[]> {
  const db = ctx.db<typeof schema>();
  let rows = await db
    .select()
    .from(schema.sessions)
    .orderBy(asc(schema.sessions.id));
  if (rows.length === 0) {
    const [created] = await db
      .insert(schema.sessions)
      .values({ title: DEFAULT_SESSION_TITLE })
      .returning();
    if (created) rows = [created];
  }
  const oldest = rows[0];
  if (oldest) {
    const [orphan] = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(isNull(schema.messages.sessionId))
      .limit(1);
    if (orphan) {
      await db
        .update(schema.messages)
        .set({ sessionId: oldest.id })
        .where(isNull(schema.messages.sessionId));
    }
  }
  return rows;
}

let seedCheckedAt = 0;
const autoTitleCheckedAt = new Map<number, number>();
let seedInFlight: Promise<void> | null = null;
async function ensureSeed(ctx: Ctx): Promise<void> {
  // 轮询热路径去写库：结构对账（座位/模型/身份文档）30 秒内
  // 只跑一次，并发调用共享同一次；成员数据本身每次仍 fresh 读。
  if (Date.now() - seedCheckedAt < 30_000) return;
  if (seedInFlight) return seedInFlight;
  seedInFlight = ensureSeedOnce(ctx)
    .then(() => {
      seedCheckedAt = Date.now();
    })
    .finally(() => {
      seedInFlight = null;
    });
  return seedInFlight;
}
async function ensureSeedOnce(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const sessions = await ensureSessions(ctx);
  const existing = await db.select().from(schema.members);
  if (existing.length === 0) {
    await db.insert(schema.members).values(INITIAL_MEMBERS);
    await db.insert(schema.messages).values({
      sessionId: sessions[0]?.id ?? null,
      senderType: "system",
      memberId: null,
      senderName: "系统",
      content: WELCOME_MESSAGE,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: null,
    });
    await reconcileModelSeats(ctx);
    await reconcileGeminiModelNotes(ctx);
    await ensureIdentityDocs(ctx);
    return;
  }
  await reconcileClaudeSeats(ctx, existing);
  await reconcileRetiredSeats(ctx, existing);
  await reconcileModelSeats(ctx);
  await reconcileGeminiModelNotes(ctx, existing);
  await ensureIdentityDocs(ctx, existing);
}

// Gemini 通道状态备注与实测同步（2026-12-19 总管实测：gemini-4-neon /
// gemini-4-hydrogen / gemini-3.8-flash 流式调用全部正常，hydrogen
// 通道已恢复；仅 gemini-4-carbon 仍 503 账号池耗尽）。只改备注文字，
// 不动模型清单、选择与启用状态；carbon 的待恢复备注保留。
async function reconcileGeminiModelNotes(
  ctx: Ctx,
  existing?: MemberRow[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = existing ?? (await db.select().from(schema.members));
  for (const member of rows) {
    if (member.providerType !== "gemini" || member.hidden || !member.isBuiltin) continue;
    const options = parseModelOptions(member);
    let changed = false;
    const next = options.map((option) => {
      if (
        option.modelName === "gemini-4-hydrogen" &&
        /待恢复|恢复中/.test(option.note)
      ) {
        changed = true;
        return {
          ...option,
          note: option.note
            .replace(/通道待恢复|待恢复|恢复中/g, "已恢复可用")
            .replace(/已恢复可用(?:\s*·\s*已恢复可用)+/g, "已恢复可用"),
        };
      }
      return option;
    });
    if (changed) {
      await db
        .update(schema.members)
        .set({ modelOptions: JSON.stringify(next), updatedAt: new Date() })
        .where(eq(schema.members.id, member.id));
    }
  }
}

// Groq 座位已按用户要求彻底下线（2026-12-18）：内置的 Groq 行隐藏
// 并停用，getState 不再列出，成员栏/叫谁回/右侧面板/1v1 入口都不
// 再出现；行本身保留，历史消息的发送者快照与引用不受影响。用户
// 以后手动重新添加的 Groq 是非内置成员，不会被这里误伤。
async function reconcileRetiredSeats(
  ctx: Ctx,
  existing: MemberRow[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const member of existing) {
    const isBuiltinGroq =
      member.isBuiltin &&
      member.providerType === "groq" &&
      member.name.trim().toLowerCase() === "groq";
    if (isBuiltinGroq && (!member.hidden || member.enabled)) {
      await db
        .update(schema.members)
        .set({ hidden: true, enabled: false, updatedAt: new Date() })
        .where(eq(schema.members.id, member.id));
    }
  }
}

// Upgrade a pre-existing roster in place: the old lone "Muse" host seat
// becomes Muse 总管 (cyggzhenshuai), and the two Hub-relayed executor
// seats are added if missing. Sessions, messages and user edits to
// names/roles/enabled are left alone; only the structural facts of a
// Muse seat (provider, account, connection route, builtin) are kept
// true. Idempotent — a reconciled roster writes nothing.
async function reconcileClaudeSeats(ctx: Ctx, existing: MemberRow[]): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const seat of CLAUDE_SEATS) {
    const row =
      existing.find((member) => member.accountName === seat.accountName) ??
      (seat.isHost
        ? existing.find((member) => member.isHost)
        : existing.find((member) => member.name === seat.name));
    if (!row) {
      await db.insert(schema.members).values({
        name: seat.name,
        role: seat.role,
        kind: "ai",
        providerType: "muse",
        modelName: "",
        accountName: seat.accountName,
        endpointUrl: null,
        connectionStatus: seat.connectionStatus,
        enabled: true,
        isBuiltin: true,
        isHost: seat.isHost,
        color: seat.color,
        symbol: seat.symbol,
        sortOrder: seat.sortOrder,
      });
      continue;
    }
    const patch: Partial<MemberRow> = {};
    // Only the legacy default host identity is renamed; a name or role
    // the user chose themselves is never overwritten.
    if (seat.isHost && row.name === "Muse") {
      patch.name = seat.name;
      patch.symbol = seat.symbol;
      patch.color = seat.color;
    }
    if (row.accountName !== seat.accountName) patch.accountName = seat.accountName;
    if (row.providerType !== "muse") patch.providerType = "muse";
    if (row.connectionStatus !== seat.connectionStatus) {
      patch.connectionStatus = seat.connectionStatus;
    }
    if (!row.isBuiltin) patch.isBuiltin = true;
    if (row.isHost !== seat.isHost) patch.isHost = seat.isHost;
    if (seat.isHost && !row.enabled) patch.enabled = true;
    if (Object.keys(patch).length > 0) {
      patch.updatedAt = new Date();
      await db
        .update(schema.members)
        .set(patch)
        .where(eq(schema.members.id, row.id));
    }
  }
}

// A GLM seat is identified by vendor facts only — provider, name, or a
// glm-* model. Never by endpoint: OpenAI (and later Kimi) share the
// CodexAuv relay endpoint, and classifying by it once merged the new
// OpenAI seat into GLM and hid it.
function isGlmSeat(member: MemberRow): boolean {
  return (
    member.kind === "ai" &&
    (member.providerType === "zhipu" ||
      /glm|智谱/i.test(member.name) ||
      member.modelName.toLowerCase().startsWith("glm-") ||
      member.selectedModel.toLowerCase().startsWith("glm-"))
  );
}

// An image-generation seat （生图）: identified by its provider type
// only, so the OpenAI / Gemini text seats of the same vendor are
// never confused with it (gpt-image-* starts with gpt-, and
// 「Gemini 生图」contains gemini — both would otherwise be swallowed
// by the text-seat classifiers below and merged away).
function isImageSeat(member: MemberRow): boolean {
  return (
    member.kind === "ai" &&
    (member.providerType === "openai-image" ||
      member.providerType === "gemini-image")
  );
}

// The OpenAI vendor seat, likewise by vendor facts only.
function isOpenAiSeat(member: MemberRow): boolean {
  if (isImageSeat(member)) return false;
  const model = member.modelName.toLowerCase();
  const selected = member.selectedModel.toLowerCase();
  return (
    member.kind === "ai" &&
    (member.name.trim().toLowerCase() === "openai" ||
      (model.startsWith("gpt-") && !model.startsWith("gpt-image")) ||
      (selected.startsWith("gpt-") && !selected.startsWith("gpt-image")))
  );
}

function parseModelOptions(member: MemberRow): ModelOption[] {
  try {
    const parsed: unknown = JSON.parse(member.modelOptions);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (option): option is ModelOption =>
          typeof option === "object" &&
          option !== null &&
          typeof (option as ModelOption).modelName === "string" &&
          (option as ModelOption).modelName.length > 0,
      ).map((option) => ({
        modelName: option.modelName,
        label: option.label || option.modelName,
        shortLabel: option.shortLabel || option.label || option.modelName,
        note: option.note || "",
        enabled: option.enabled !== false,
        contextWindowTokens:
          typeof option.contextWindowTokens === "number" &&
          option.contextWindowTokens > 0
            ? Math.round(option.contextWindowTokens)
            : null,
      }));
    }
  } catch {
    // Stored value is ours; a parse failure means no picker.
  }
  return [];
}

function selectedModelOf(member: MemberRow): string {
  const options = parseModelOptions(member).filter((option) => option.enabled);
  if (options.some((option) => option.modelName === member.selectedModel)) {
    return member.selectedModel;
  }
  if (options.some((option) => option.modelName === member.modelName)) {
    return member.modelName;
  }
  return options[0]?.modelName ?? member.modelName;
}

// Vendor display name: the seat is the vendor (GLM), the model is an
// internal choice shown only in the picker menu and reply annotation.
function vendorName(member: MemberRow): string {
  return member.name === "智谱 GLM" ? "GLM" : member.name;
}

function modelOptionFor(
  member: MemberRow,
  modelName: string,
): ModelOption | undefined {
  return parseModelOptions(member).find(
    (option) => option.modelName === modelName,
  );
}

// Follow mergedIntoId to the surviving seat (the folded GLM seat
// resolves to the single 智谱 GLM seat).
function resolveMember(
  members: MemberRow[],
  id: number,
): MemberRow | undefined {
  let current = members.find((member) => member.id === id);
  const seen = new Set<number>();
  while (current?.mergedIntoId && !seen.has(current.id)) {
    seen.add(current.id);
    current = members.find((member) => member.id === current?.mergedIntoId);
  }
  return current;
}

function parseTargetModels(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && value) out[key] = value;
      }
      return out;
    }
  } catch {
    // Stored value is ours; a parse failure means no snapshot.
  }
  return {};
}

// A copy of the member row carrying the model chosen for one message,
// so queue/prompts report exactly that model.
function withModelSnapshot(
  member: MemberRow,
  modelName: string | undefined,
): MemberRow {
  if (!modelName || modelName === member.modelName) return member;
  return { ...member, modelName, selectedModel: modelName };
}

// Fold the two GLM seats into one selectable 智谱 GLM seat and give
// GLM / DeepSeek their model options. Idempotent: a reconciled roster
// writes nothing, the user's persisted model choice is kept, and
// history messages keep their senderName snapshots (only their
// memberId pointer moves to the surviving seat).
async function reconcileModelSeats(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const members = await db.select().from(schema.members);

  const glmRows = members.filter(isGlmSeat);
  if (glmRows.length > 0) {
    const primary =
      glmRows.find((row) => row.modelName === "glm-5.3-flash") ??
      [...glmRows].sort((a, b) => a.id - b.id)[0];
    if (primary) {
      const others = glmRows.filter((row) => row.id !== primary.id);
      // 只合并历史内置重复座位；用户自建的第二 GLM 座位不动。
      const toMerge = others.filter((row) => !row.hidden && row.isBuiltin);
      const connectedRow = glmRows.find(
        (row) => row.connectionStatus === "connected",
      );
      const patch: Partial<MemberRow> = {};
      if (["GLM-5.3-Flash", "GLM-5.3"].includes(primary.name)) {
        patch.name = "智谱 GLM";
        patch.symbol = "智";
        patch.color = "#5e7a6a";
      }
      if (/日常跑量|旗舰|难题攻坚/.test(primary.role)) {
        patch.role = "中文担当";
      }
      if (primary.providerType !== "zhipu") patch.providerType = "zhipu";
      if (!primary.endpointUrl && connectedRow?.endpointUrl) {
        patch.endpointUrl = connectedRow.endpointUrl;
      }
      if (connectedRow && primary.connectionStatus !== "connected") {
        patch.connectionStatus = "connected";
      }
      const storedGlmOptions = parseModelOptions(primary);
      if (
        primary.modelOptions === "[]" ||
        primary.modelOptions === "" ||
        // Options belonging to another vendor (a past bug wrote the
        // OpenAI set onto this seat) are not a user choice: restore
        // the GLM set. An explicitly emptied list ("null") is kept.
        (storedGlmOptions.length > 0 &&
          !storedGlmOptions.some((option) =>
            option.modelName.toLowerCase().startsWith("glm-"),
          ))
      ) {
        patch.modelOptions = JSON.stringify(GLM_MODEL_OPTIONS);
      }
      const glmOptions =
        patch.modelOptions !== undefined
          ? GLM_MODEL_OPTIONS
          : storedGlmOptions.filter((option) => option.enabled);
      const selected = glmOptions.some(
        (option) => option.modelName === primary.selectedModel,
      )
        ? primary.selectedModel
        : (glmOptions[0]?.modelName ?? "glm-5.3-flash");
      if (primary.selectedModel !== selected) patch.selectedModel = selected;
      if (primary.modelName !== selected) patch.modelName = selected;
      // 不强行改用户对主座位的停用/隐藏决定；仅当它被误合并
      // 到别家座位时扶正。
      if (primary.hidden && primary.mergedIntoId !== null) {
        patch.hidden = false;
        patch.mergedIntoId = null;
      }
      if (Object.keys(patch).length > 0) {
        patch.updatedAt = new Date();
        await db
          .update(schema.members)
          .set(patch)
          .where(eq(schema.members.id, primary.id));
      }
      for (const other of toMerge) {
        await db
          .update(schema.members)
          .set({
            hidden: true,
            enabled: false,
            mergedIntoId: primary.id,
            updatedAt: new Date(),
          })
          .where(eq(schema.members.id, other.id));
        // Point live references at the surviving seat; message
        // senderName snapshots stay exactly as they were.
        await db
          .update(schema.sessions)
          .set({ directMemberId: primary.id })
          .where(eq(schema.sessions.directMemberId, other.id));
        await db
          .update(schema.messages)
          .set({ memberId: primary.id })
          .where(eq(schema.messages.memberId, other.id));
        await db
          .update(schema.tasks)
          .set({ assigneeMemberId: primary.id })
          .where(eq(schema.tasks.assigneeMemberId, other.id));
        await db
          .update(schema.approvals)
          .set({ memberId: primary.id })
          .where(eq(schema.approvals.memberId, other.id));
      }
    }
  }

  for (const row of members) {
    const isDeepSeekSeat =
      row.kind === "ai" &&
      row.isBuiltin &&
      !row.hidden &&
      (row.name.toLowerCase().includes("deepseek") ||
        (row.endpointUrl ?? "").includes("api.deepseek.com"));
    if (!isDeepSeekSeat) continue;
    const patch: Partial<MemberRow> = {};
    if (row.modelOptions === "[]" || row.modelOptions === "") {
      patch.modelOptions = JSON.stringify(DEEPSEEK_MODEL_OPTIONS);
    }
    const dsOptions =
      patch.modelOptions !== undefined
        ? DEEPSEEK_MODEL_OPTIONS
        : parseModelOptions(row).filter((option) => option.enabled);
    const selected = dsOptions.some(
      (option) => option.modelName === row.selectedModel,
    )
      ? row.selectedModel
      : dsOptions.some((option) => option.modelName === row.modelName)
        ? row.modelName
        : (dsOptions[0]?.modelName ?? "deepseek-flash");
    if (row.selectedModel !== selected) patch.selectedModel = selected;
    if (row.modelName !== selected) patch.modelName = selected;
    if (Object.keys(patch).length > 0) {
      patch.updatedAt = new Date();
      await db
        .update(schema.members)
        .set(patch)
        .where(eq(schema.members.id, row.id));
    }
  }

  // OpenAI vendor seat (verified through the CodexAuv relay,
  // custom.codexauv-openai connector): exactly one seat, display name
  // OpenAI, models chosen inside the seat like GLM / DeepSeek. A seat
  // the old endpoint-based GLM classification merged away is revived
  // in place (same id), never duplicated.
  const openAiRows = members.filter(isOpenAiSeat);
  if (openAiRows.length === 0) {
    const userSeat = members.find((member) => member.kind === "user");
    const maxSort = members.reduce(
      (max, member) => Math.max(max, member.sortOrder),
      0,
    );
    const sortOrder = userSeat ? userSeat.sortOrder : maxSort + 1;
    if (userSeat) {
      await db
        .update(schema.members)
        .set({ sortOrder: userSeat.sortOrder + 1, updatedAt: new Date() })
        .where(eq(schema.members.id, userSeat.id));
    }
    await db.insert(schema.members).values({
      name: "OpenAI",
      role: "综合推理",
      kind: "ai",
      providerType: "openai_compatible",
      modelName: "gpt-6.2-sol",
      modelOptions: JSON.stringify(OPENAI_MODEL_OPTIONS),
      selectedModel: "gpt-6.2-sol",
      endpointUrl: "https://codexauv.com/v1",
      connectionStatus: "connected",
      enabled: true,
      isBuiltin: true,
      isHost: false,
      color: "#3d6e63",
      symbol: "O",
      sortOrder,
    });
  } else {
    const primary =
      openAiRows.find((row) => row.isBuiltin) ??
      [...openAiRows].sort((a, b) => a.id - b.id)[0];
    if (primary) {
      const patch: Partial<MemberRow> = {};
      if (!primary.role) patch.role = "综合推理";
      if (!primary.endpointUrl && primary.isBuiltin) {
        patch.endpointUrl = "https://codexauv.com/v1";
      }
      // 不覆盖用户对座位的停用/断开/隐藏决定；仅误合并扶正。
      if (primary.hidden && primary.mergedIntoId !== null) {
        patch.hidden = false;
        patch.mergedIntoId = null;
      }
      const storedOptions = parseModelOptions(primary);
      if (
        primary.modelOptions === "[]" ||
        primary.modelOptions === "" ||
        (storedOptions.length > 0 &&
          !storedOptions.some((option) =>
            option.modelName.toLowerCase().startsWith("gpt-"),
          ))
      ) {
        patch.modelOptions = JSON.stringify(OPENAI_MODEL_OPTIONS);
      }
      const options =
        patch.modelOptions !== undefined
          ? OPENAI_MODEL_OPTIONS
          : storedOptions.filter((option) => option.enabled);
      const selected = options.some(
        (option) => option.modelName === primary.selectedModel,
      )
        ? primary.selectedModel
        : options.some((option) => option.modelName === primary.modelName)
          ? primary.modelName
          : (options[0]?.modelName ?? "gpt-6.2-sol");
      if (primary.selectedModel !== selected) patch.selectedModel = selected;
      if (primary.modelName !== selected) patch.modelName = selected;
      if (Object.keys(patch).length > 0) {
        patch.updatedAt = new Date();
        await db
          .update(schema.members)
          .set(patch)
          .where(eq(schema.members.id, primary.id));
      }
      // 只折叠历史内置重复座位，用户自建座位不动。
      for (const other of openAiRows.filter(
        (row) => row.id !== primary.id && !row.hidden && row.isBuiltin,
      )) {
        await db
          .update(schema.members)
          .set({
            hidden: true,
            enabled: false,
            mergedIntoId: primary.id,
            updatedAt: new Date(),
          })
          .where(eq(schema.members.id, other.id));
        await db
          .update(schema.sessions)
          .set({ directMemberId: primary.id })
          .where(eq(schema.sessions.directMemberId, other.id));
        await db
          .update(schema.messages)
          .set({ memberId: primary.id })
          .where(eq(schema.messages.memberId, other.id));
        await db
          .update(schema.tasks)
          .set({ assigneeMemberId: primary.id })
          .where(eq(schema.tasks.assigneeMemberId, other.id));
        await db
          .update(schema.approvals)
          .set({ memberId: primary.id })
          .where(eq(schema.approvals.memberId, other.id));
      }
    }
  }

  // The two image seats （生图， verified through the CodexAuv relay
  // with their own keys): exactly one each, shown separately from the
  // OpenAI / Gemini text seats, models chosen inside the seat and
  // remembered per session like every other vendor seat. Calling one
  // is an image request: the manager generates the picture and posts
  // it back as that member (postMemberMessage with images).
  const IMAGE_SEATS = [
    {
      name: "OpenAI 生图",
      providerType: "openai-image" as const,
      endpointUrl: "https://codexauv.com/v1",
      options: OPENAI_IMAGE_MODEL_OPTIONS,
      modelPrefix: "gpt-image-",
      color: "#96685e",
      symbol: "图",
    },
    {
      name: "Gemini 生图",
      providerType: "gemini-image" as const,
      endpointUrl: "https://codexauv.com/v1beta",
      options: GEMINI_IMAGE_MODEL_OPTIONS,
      modelPrefix: "gemini-nano-banana-",
      color: "#5d7590",
      symbol: "图",
    },
  ];
  // Fresh rows (the OpenAI seat may have just been inserted above).
  const currentMembers = await db.select().from(schema.members);
  for (const seat of IMAGE_SEATS) {
    const rows = currentMembers.filter(
      (member) =>
        member.kind === "ai" &&
        (member.providerType === seat.providerType ||
          member.name.trim() === seat.name),
    );
    const primary =
      rows.find((row) => row.isBuiltin) ??
      [...rows].sort((a, b) => a.id - b.id)[0];
    if (!primary) {
      const maxSort = currentMembers.reduce(
        (max, member) => Math.max(max, member.sortOrder),
        0,
      );
      const [inserted] = await db
        .insert(schema.members)
        .values({
          name: seat.name,
          role: "图像生成",
          kind: "ai",
          providerType: seat.providerType,
          modelName: seat.options[0]?.modelName ?? "",
          modelOptions: JSON.stringify(seat.options),
          selectedModel: seat.options[0]?.modelName ?? "",
          endpointUrl: seat.endpointUrl,
          connectionStatus: "connected",
          enabled: true,
          isBuiltin: true,
          isHost: false,
          color: seat.color,
          symbol: seat.symbol,
          sortOrder: maxSort + 1,
        })
        .returning();
      if (inserted) currentMembers.push(inserted);
      continue;
    }
    const patch: Partial<MemberRow> = {};
    if (!primary.role) patch.role = "图像生成";
    if (!primary.endpointUrl && primary.isBuiltin) {
      patch.endpointUrl = seat.endpointUrl;
    }
    if (primary.hidden && primary.mergedIntoId !== null) {
      patch.hidden = false;
      patch.mergedIntoId = null;
    }
    const storedOptions = parseModelOptions(primary);
    if (
      primary.modelOptions === "[]" ||
      primary.modelOptions === "" ||
      (storedOptions.length > 0 &&
        !storedOptions.some((option) =>
          option.modelName.toLowerCase().startsWith(seat.modelPrefix),
        ))
    ) {
      patch.modelOptions = JSON.stringify(seat.options);
    }
    const options =
      patch.modelOptions !== undefined
        ? seat.options
        : storedOptions.filter((option) => option.enabled);
    const selected = options.some(
      (option) => option.modelName === primary.selectedModel,
    )
      ? primary.selectedModel
      : options.some((option) => option.modelName === primary.modelName)
        ? primary.modelName
        : (options[0]?.modelName ?? seat.options[0]?.modelName ?? "");
    if (primary.selectedModel !== selected) patch.selectedModel = selected;
    if (primary.modelName !== selected) patch.modelName = selected;
    if (Object.keys(patch).length > 0) {
      patch.updatedAt = new Date();
      await db
        .update(schema.members)
        .set(patch)
        .where(eq(schema.members.id, primary.id));
    }
    for (const other of rows.filter(
      (row) => row.id !== primary.id && !row.hidden && row.isBuiltin,
    )) {
      await db
        .update(schema.members)
        .set({
          hidden: true,
          enabled: false,
          mergedIntoId: primary.id,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, other.id));
      await db
        .update(schema.sessions)
        .set({ directMemberId: primary.id })
        .where(eq(schema.sessions.directMemberId, other.id));
      await db
        .update(schema.messages)
        .set({ memberId: primary.id })
        .where(eq(schema.messages.memberId, other.id));
      await db
        .update(schema.tasks)
        .set({ assigneeMemberId: primary.id })
        .where(eq(schema.tasks.assigneeMemberId, other.id));
      await db
        .update(schema.approvals)
        .set({ memberId: primary.id })
        .where(eq(schema.approvals.memberId, other.id));
    }
  }
}

async function loadSession(ctx: Ctx, sessionId: number): Promise<SessionRow> {
  await ensureSeed(ctx);
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.id, sessionId))
    .limit(1);
  if (!row) throw new Error("找不到这个会话，可能已被删除");
  return row;
}

async function touchSession(ctx: Ctx, sessionId: number): Promise<void> {
  await ctx
    .db<typeof schema>()
    .update(schema.sessions)
    .set({ updatedAt: new Date() })
    .where(eq(schema.sessions.id, sessionId));
}

// 「新会话」, then 「新会话 2」, 「新会话 3」… skipping titles already taken.
function nextAutoTitle(existingTitles: string[]): string {
  const taken = new Set(existingTitles);
  if (!taken.has("新会话")) return "新会话";
  for (let n = 2; ; n += 1) {
    const candidate = `新会话 ${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function isAutoTitle(title: string): boolean {
  // 占位名一律可被自动标题替换：「新会话」「1」「聊天」「未命名」等。
  return /^(新会话( \d+)?|聊天|未命名(会话)?|\d+|新聊天|对话)$/.test(
    title.trim(),
  );
}

// 从第一条用户消息生成会话标题：去掉 @提及与轮次标记，取第一句。
function titleFromContent(content: string): string {
  const cleaned = content
    .replace(/【[^】]{0,20}】/g, "")
    .replace(/@[^\s@]+/g, "")
    .replace(/[#>*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const firstClause = cleaned.split(/[。！？!?；;\n]/)[0]?.trim() ?? "";
  const title = (firstClause || cleaned).slice(0, 24).trim();
  return title;
}

// Roster order: the three Muse seats first （总管， 执行一号， 执行二号）,
// then the other model seats, then Wang — regardless of the sort_order
// values older rosters were seeded with.
const EXECUTOR_NUMERALS = [
  "一", "二", "三", "四", "五", "六", "七", "八", "九", "十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
];

function executorNumberOf(member: MemberRow): number | null {
  const match = member.name.match(/执行(.+?)号/);
  if (!match?.[1]) return null;
  const index = EXECUTOR_NUMERALS.indexOf(match[1]);
  return index >= 0 ? index + 1 : null;
}

function rosterRank(member: MemberRow): number {
  if (member.isHost) return 0;
  if (isClaudeSeat(member)) {
    return executorNumberOf(member) ?? 9;
  }
  if (member.kind === "user") return 100;
  return 10 + member.sortOrder;
}

async function loadMembers(ctx: Ctx): Promise<MemberRow[]> {
  await ensureSeed(ctx);
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.members)
    .orderBy(asc(schema.members.sortOrder), asc(schema.members.id));
  return rows.sort(
    (a, b) => rosterRank(a) - rosterRank(b) || a.sortOrder - b.sortOrder || a.id - b.id,
  );
}

function isClaudeSeat(member: MemberRow): boolean {
  return member.kind === "ai" && member.providerType === "muse";
}

// An external model that is really connected: the manager calls its API
// through the registered secure connector and writes the reply back.
// DeepSeek is the first; any member flipped to "connected" joins in.
function isExternalConnected(member: MemberRow): boolean {
  return (
    member.kind === "ai" &&
    member.providerType !== "muse" &&
    member.providerType !== "user" &&
    member.connectionStatus === "connected"
  );
}

// ---- API 直连 -------------------------------------------------------
// A connected external seat with a saved API key whose endpoint still
// matches the one the key was saved for is called directly by this
// backend (parallel, no manager round-trip). Without a key — or after
// the endpoint was edited elsewhere — the seat stays on manager relay,
// and the saved key is never sent to a different address.
function normalizeEndpoint(raw: string | null): string {
  return (raw ?? "").trim().replace(/\/+$/, "");
}

function apiKeySaved(member: MemberRow): boolean {
  return Boolean(member.apiKeyCipher && member.apiKeyIv && member.apiKeyEncKey);
}

// 宿主密钥密文一律不算直连就绪：宿主密钥跨调用不持久已实证
// （Gemini 座位重填后仍是 host 孤儿密文、解不开），哪怕最近错误
// 被清掉也不能假装直连。恢复只有两条路：verifyDirectCredentials
// 当场解密成功并转存 legacy，或用户在指挥台重新填 Key 走
// saveMemberApiKey 的 legacy 保存 + 解密回读验证。恢复前 @它
// 直接走总管中转，不产生注定失败的直连派发。
function apiCredentialBroken(member: MemberRow): boolean {
  return member.apiKeyEncKey === HOST_KEY_MARKER;
}

function isApiDirectReady(member: MemberRow): boolean {
  return (
    isExternalConnected(member) &&
    apiKeySaved(member) &&
    !apiCredentialBroken(member) &&
    normalizeEndpoint(member.endpointUrl).length > 0 &&
    normalizeEndpoint(member.endpointUrl) ===
      normalizeEndpoint(member.apiKeyEndpointUrl)
  );
}

// A member the dispatch queue can actually reach: the host directly, an
// executor via Hub relay, or a connected external model via API call.
// Pending model seats are never reachable.
function isReachableSeat(member: MemberRow): boolean {
  return isClaudeSeat(member) || isExternalConnected(member);
}

function isHubSeat(member: MemberRow): boolean {
  return isClaudeSeat(member) && !member.isHost;
}

// DeepSeek's registered connector helper, so the manager prompt can name
// the exact verified call instead of rediscovering it each time.
function isDeepSeek(member: MemberRow): boolean {
  return (
    isExternalConnected(member) &&
    (member.name.toLowerCase().includes("deepseek") ||
      (member.endpointUrl ?? "").includes("api.deepseek.com"))
  );
}

function isGeminiSeat(member: MemberRow): boolean {
  return (
    isExternalConnected(member) &&
    !isImageSeat(member) &&
    (member.providerType === "gemini" ||
      member.name.toLowerCase().includes("gemini"))
  );
}

function toMember(row: MemberRow): z.infer<typeof memberSchema> {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    kind: row.kind,
    requestKind: isImageSeat(row) ? ("image" as const) : ("chat" as const),
    visionSupport: visionSupportOf(row),
    providerType: row.providerType,
    modelName: row.modelName,
    modelOptions: parseModelOptions(row),
    selectedModel: selectedModelOf(row),
    hidden: row.hidden,
    mergedIntoId: row.mergedIntoId,
    accountName: row.accountName,
    endpointUrl: row.endpointUrl,
    connectionStatus: row.connectionStatus,
    enabled: row.enabled,
    isBuiltin: row.isBuiltin,
    isHost: row.isHost,
    soulText: row.soulText,
    soulSyncStatus: row.soulSyncStatus,
    identityDoc: row.identityDoc,
    identityDocIsDefault: row.identityDocIsDefault,
    identityDocUpdatedAt: row.identityDocUpdatedAt
      ? row.identityDocUpdatedAt.toISOString()
      : null,
    quotaText: row.quotaText,
    hubStatusText: row.hubStatusText,
    syncedAt: row.syncedAt ? row.syncedAt.toISOString() : null,
    apiKeySaved: apiKeySaved(row),
    apiDirect: isApiDirectReady(row),
    apiCredentialBroken: apiCredentialBroken(row),
    apiReasoningEffort: row.apiReasoningEffort,
    apiDirectLastOkAt: row.apiDirectLastOkAt
      ? row.apiDirectLastOkAt.toISOString()
      : null,
    apiDirectLastError: row.apiDirectLastError,
    apiDirectLastMs: row.apiDirectLastMs,
    apiDirectAvgMs: row.apiDirectAvgMs,
    apiDirectSuccessCount: row.apiDirectSuccessCount,
    apiDirectFailCount: row.apiDirectFailCount,
    apiDirectLastFailAt: row.apiDirectLastFailAt
      ? row.apiDirectLastFailAt.toISOString()
      : null,
    contextWindowTokens: contextWindowOf(row, selectedModelOf(row)),
    usageCalibration: row.usageCalibration,
    usageCalibrationSamples: row.usageCalibrationSamples,
    color: row.color,
    symbol: row.symbol,
    sortOrder: row.sortOrder,
  };
}

function parseTargetIds(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((value): value is number => typeof value === "number");
    }
  } catch {
    // Stored value is ours; a parse failure just means no targets recorded.
  }
  return [];
}

function parseEditHistory(
  raw: string,
): { content: string; editedAt: string }[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is { content: string; editedAt: string } =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { content?: unknown }).content === "string",
      );
    }
  } catch {
    // Stored value is ours; a parse failure just means no history.
  }
  return [];
}

function parseToolTrace(raw: string): ToolStep[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is ToolStep =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as ToolStep).tool === "string",
      )
      .slice(0, 24)
      .map((entry) => ({
        step: typeof entry.step === "number" ? entry.step : 1,
        tool: entry.tool,
        argsSummary: String(entry.argsSummary ?? "").slice(0, 200),
        resultSummary: String(entry.resultSummary ?? "").slice(0, 300),
        durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
        ok: entry.ok !== false,
      }));
  } catch {
    return [];
  }
}

// 多引用解析：优先 quotes_json（新），空/坏时回退单引用列合成
// 一条（历史消息）。同消息同摘录去重，上限 MAX_QUOTES。
function parseQuotesJson(raw: string | null | undefined): QuoteRef[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: QuoteRef[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Partial<QuoteRef>;
      if (typeof item.messageId !== "number" || item.messageId <= 0) continue;
      const quote: QuoteRef = {
        messageId: item.messageId,
        senderName: String(item.senderName ?? "").slice(0, 60),
        excerpt: String(item.excerpt ?? "").slice(0, 1000),
      };
      const key = `${quote.messageId}:${quote.excerpt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(quote);
      if (out.length >= MAX_QUOTES) break;
    }
    return out;
  } catch {
    return [];
  }
}
function quotesOfRow(row: {
  quotesJson?: string | null;
  quoteMessageId?: number | null;
  quoteSenderName?: string | null;
  quoteExcerpt?: string | null;
}): QuoteRef[] {
  const parsed = parseQuotesJson(row.quotesJson);
  if (parsed.length > 0) return parsed;
  if (row.quoteMessageId != null && (row.quoteExcerpt ?? "").trim()) {
    return [
      {
        messageId: row.quoteMessageId,
        senderName: row.quoteSenderName ?? "",
        excerpt: row.quoteExcerpt ?? "",
      },
    ];
  }
  return [];
}
// 历史行渲染：这条消息当时引用的全部条目逐行标明出处。
function quoteLinesOfRow(row: {
  quotesJson?: string | null;
  quoteMessageId?: number | null;
  quoteSenderName?: string | null;
  quoteExcerpt?: string | null;
}): string {
  return quotesOfRow(row)
    .filter((quote) => quote.excerpt && quote.senderName)
    .map((quote) => `（引用 ${quote.senderName} 的消息：「${quote.excerpt}」）\n`)
    .join("");
}
// 当前问题引用块：每条引用整条原文带上（划选时标明划选部分），
// 多条依次编号呈现，成员能分清用户在问哪几条。
function quoteBlocksText(
  quotes: (QuoteRef & { fullText: string })[],
): string {
  return quotes
    .map((quote, index) => {
      const label =
        quotes.length > 1 ? `引用 ${index + 1}/${quotes.length} · ` : "";
      return quote.fullText &&
        quote.fullText !== quote.excerpt &&
        !quote.fullText.startsWith(quote.excerpt)
        ? `「${label}引用 ${quote.senderName} 的消息 #${quote.messageId}（用户划选了其中一段，下面是被引用消息全文）」\n划选部分：「${quote.excerpt}」\n全文：\n${quote.fullText}\n\n`
        : `「${label}引用 ${quote.senderName} 的消息 #${quote.messageId}（用户引用这条在问，下面是全文）」\n${quote.fullText || quote.excerpt}\n\n`;
    })
    .join("");
}

function toMessage(row: MessageRow): z.infer<typeof messageSchema> {
  return {
    id: row.id,
    sessionId: row.sessionId,
    senderType: row.senderType,
    memberId: row.memberId,
    senderName: row.senderName,
    senderModel: row.senderModel,
    content: row.content,
    targetMemberIds: parseTargetIds(row.targetMemberIds),
    revision: row.revision ?? 1,
    hostStatus: row.hostStatus,
    replyToId: row.replyToId,
    quoteMessageId: row.quoteMessageId,
    quoteSenderName: row.quoteSenderName,
    quoteExcerpt: row.quoteExcerpt,
    quotes: quotesOfRow(row),
    contextScope: row.contextScope,
    contextEstimatedTokens: row.contextEstimatedTokens,
    hasContextPreview: row.contextSnapshot.length > 0,
    directTargets: [],
    hubTargets: [],
    attachments: [],
    superseded: row.supersededAt !== null,
    editCount: parseEditHistory(row.editHistory).length,
    usageInputTokens: row.usageInputTokens,
    usageOutputTokens: row.usageOutputTokens,
    usageTotalTokens: row.usageTotalTokens,
    durationMs: row.durationMs,
    dispatchWaitMs: null,
    generationMs: null,
    route: row.route,
    reasoningText: row.reasoningText,
    roundKind: row.roundKind,
    picked: row.pickedAt !== null,
    toolsEnabled: row.toolsEnabled,
    toolTrace: parseToolTrace(row.toolTrace),
    skillName: row.skillName,
    createdAt: row.createdAt.toISOString(),
  };
}

// ---- 上下文管理 -----------------------------------------------------
// 分层组装（和 Codex / Claude Code 一致）：短会话完整原文发送；长
// 会话早期对话压缩成摘要、最近对话保持原文；置顶背景永远包含；
// 用户当前问题永远原文。讨论时各模型看同一份原始材料，总管不先
// 总结再问——只有派活时才写任务简报，那是另一回事。

// 粗估 token：中文等 CJK 字符约 0.8 token/字，其余约 4 字符/token。
// 界面与队列都标注为估算，不冒充精确计费数。
function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.8 + other / 4);
}

type AttachmentInfo = z.infer<typeof attachmentSchema>;

type ContextRow = {
  id: number;
  senderType: "user" | "member" | "system";
  memberId: number | null;
  senderName: string;
  content: string;
  targetMemberIds: string;
  createdAt: Date;
  attachments?: AttachmentInfo[];
  quoteMessageId?: number | null;
  quoteSenderName?: string;
  quoteExcerpt?: string;
  quotesJson?: string;
  roundKind?: string;
};

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_MESSAGE = 6;
const MAX_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 50000;

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml",
  "yml", "toml", "ini", "log", "js", "jsx", "ts", "tsx", "py", "java",
  "c", "h", "cpp", "hpp", "cs", "go", "rs", "rb", "php", "swift", "kt",
  "sh", "bash", "zsh", "sql", "html", "css", "scss", "vue", "svelte",
]);

function sniffMimeType(bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, 16);
  const starts = (sig: number[]) => sig.every((b, i) => head[i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (
    starts([0x52, 0x49, 0x46, 0x46]) &&
    head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50
  ) {
    return "image/webp";
  }
  if (starts([0x25, 0x50, 0x44, 0x46])) return "application/pdf";
  return null;
}

// 视频/音频按扩展名补 mime：Hub 或成员回发偶尔只给文件名、
// mime 为空或 octet-stream，blob 若按 octet-stream 存，浏览器
// 播放器会拒播。补齐后消息内可直接在线播放，下载不变。
const MEDIA_MIME_BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
};
function mediaMimeOf(filename: string, mimeType: string): string {
  const declared = (mimeType || "").toLowerCase();
  if (declared.startsWith("video/") || declared.startsWith("audio/")) {
    return mimeType;
  }
  if (declared && declared !== "application/octet-stream") return mimeType;
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return MEDIA_MIME_BY_EXTENSION[ext] ?? mimeType;
}

// Hub 直链流式播放小范围测试（2026-12-20）：视频本体仍在空间
// blob，默认播放链不变；只有用户在某个视频上点「Hub 直链测试」
// 才把这一个视频同步到 Hub 媒体库（空间侧 ≤64MB；Hub 服务端
// MAX_UPLOAD_BYTES 硬编码 10MB 未改时会回 413 如实报错），
// 映射存 app_meta 去重（同附件同大小不重复上传），再签 60 秒
// 下载票据给播放器直链 Range 边下边播。失败由前端自动回退
// 现有 MSE/Blob 阶梯。存量不迁移、不自动同步。
const HUB_STREAM_TEST_KEY = "hub-stream-test:v1";
const HUB_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
type HubStreamTestEntry = {
  fileId: string;
  filename: string;
  sizeBytes: number;
  syncedAt: number;
};
async function loadHubStreamTestMap(
  ctx: Ctx,
): Promise<Record<string, HubStreamTestEntry>> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.appMeta)
    .where(eq(schema.appMeta.key, HUB_STREAM_TEST_KEY))
    .limit(1)
    .catch(() => [undefined]);
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, HubStreamTestEntry> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      const entry = value as Partial<HubStreamTestEntry> | null;
      if (
        entry &&
        typeof entry.fileId === "string" &&
        /^[A-Za-z0-9._-]+$/.test(entry.fileId) &&
        typeof entry.sizeBytes === "number"
      ) {
        out[key] = {
          fileId: entry.fileId,
          filename: typeof entry.filename === "string" ? entry.filename : "",
          sizeBytes: entry.sizeBytes,
          syncedAt: typeof entry.syncedAt === "number" ? entry.syncedAt : 0,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}
async function saveHubStreamTestEntry(
  ctx: Ctx,
  attachmentId: number,
  entry: HubStreamTestEntry,
): Promise<void> {
  const map = await loadHubStreamTestMap(ctx);
  map[String(attachmentId)] = entry;
  const value = JSON.stringify(map);
  await ctx
    .db<typeof schema>()
    .insert(schema.appMeta)
    .values({ key: HUB_STREAM_TEST_KEY, value })
    .onConflictDoUpdate({ target: schema.appMeta.key, set: { value } });
}

function attachmentKind(
  filename: string,
  mimeType: string,
): "image" | "text" | "file" {
  if (mimeType.startsWith("image/")) return "image";
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return "text";
  }
  return "file";
}

type AttachmentRow = typeof schema.attachments.$inferSelect;

async function toAttachment(
  ctx: Ctx,
  row: AttachmentRow,
  includeText: boolean,
): Promise<AttachmentInfo> {
  let url = "";
  try {
    url = await ctx.blobs.getUrl(row.blobKey);
  } catch {
    url = "";
  }
  let posterUrl = "";
  if (row.posterBlobKey) {
    try {
      posterUrl = await ctx.blobs.getUrl(row.posterBlobKey);
    } catch {
      posterUrl = "";
    }
  }
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    kind: row.kind,
    blobKey: row.blobKey,
    url,
    posterUrl,
    textContent: includeText ? row.textContent : "",
    origin: row.origin,
    hasExtractedText: row.textContent.length > 0,
    createdAt: row.createdAt.toISOString(),
  };
}

async function loadAttachmentsByMessage(
  ctx: Ctx,
  messageIds: number[],
  includeText: boolean,
): Promise<Map<number, AttachmentInfo[]>> {
  const map = new Map<number, AttachmentInfo[]>();
  if (messageIds.length === 0) return map;
  const db = ctx.db<typeof schema>();
  const rows: (typeof schema.attachments.$inferSelect)[] = [];
  for (let i = 0; i < messageIds.length; i += 400) {
    rows.push(
      ...(await db
        .select()
        .from(schema.attachments)
        .where(inArray(schema.attachments.messageId, messageIds.slice(i, i + 400)))
        .orderBy(asc(schema.attachments.id))),
    );
  }
  for (const row of rows) {
    if (row.messageId === null) continue;
    const list = map.get(row.messageId) ?? [];
    list.push(await toAttachment(ctx, row, includeText));
    map.set(row.messageId, list);
  }
  return map;
}

// 附件在组装文本里的呈现：文本类把提取正文标注文件名放进来；图片
// 只留占位说明（本体走多模态另行发送）；PDF 等未提取正文的明确
// 说明没读过，不让模型假装看过。
function attachmentBlock(
  attachment: AttachmentInfo,
  vision: VisionSupport = "unknown",
): string {
  if (attachment.kind === "text") {
    return attachment.textContent
      ? `【附件文本：${attachment.filename}】\n${attachment.textContent}`
      : `【附件：${attachment.filename}（文本为空或未能提取）】`;
  }
  if (attachment.kind === "image") {
    if (vision === "no") {
      return `【图片附件：${attachment.filename}（你这个模型不支持视觉输入，图片本体没有发给你，你看不到这张图；请明确说明看不到，不要假装看过，也不要根据文件名猜测画面。可以请总管或支持视觉的成员转述画面要点）】`;
    }
    if (vision === "yes") {
      return `【图片附件：${attachment.filename}（图片本体随本次请求以多模态图片内容块一同发送，就在本段文字之后；请直接看图回答。若你那边确实没收到图片内容块，请明确说明没收到，不要假装看过）】`;
    }
    return `【图片附件：${attachment.filename}（图片本体随本次请求以多模态图片内容块一同发送；若你的模型不支持视觉或没收到图片内容块，请明确说明看不到，不要假装看过）】`;
  }
  if (attachment.textContent) {
    return `【附件正文：${attachment.filename}（已提取进上下文）】\n${attachment.textContent}`;
  }
  if (
    attachment.mimeType.startsWith("video/") ||
    attachment.mimeType.startsWith("audio/")
  ) {
    const mediaLabel = attachment.mimeType.startsWith("video/") ? "视频" : "音频";
    return `【${mediaLabel}附件：${attachment.filename}（${attachment.mimeType}，${mediaLabel}本体没有发给你，你看不到/听不到内容；请明确说明，不要根据文件名猜测内容。可以请总管或能处理${mediaLabel}的成员转述要点）】`;
  }
  return `【文件附件：${attachment.filename}（${attachment.mimeType}，正文未能提取进上下文，可能是扫描件或加密文件；若你无法读取该文件，请明确说明，不要假装读过）】`;
}

function messageTokens(row: ContextRow): number {
  const attachmentTokens = (row.attachments ?? []).reduce(
    (sum, attachment) =>
      sum +
      estimateTokens(attachment.textContent) +
      (attachment.kind === "image" ? 1000 : attachment.kind === "file" ? 200 : 0),
    0,
  );
  return estimateTokens(`${row.senderName}：${row.content}`) + 4 + attachmentTokens;
}

function scopeLabel(scope: ContextScope): string {
  return scope === "full"
    ? "完整会话"
    : scope === "member"
      ? "仅与该成员相关对话"
      : "仅当前问题";
}


// ---- 模型窗口登记与估算校准 ----------------------------------------
// 每座位所选模型登记一个上下文窗口（token）：模型选项里登记的
// 优先，没登记按厂商/模型名给保守默认值。圆环、压缩触发与超窗
// 保护按所选成员的最小窗口叠加判断；用户设的提醒/压缩阈值本身
// 不改。窗口是登记估算值，可经 setMemberModelOptions 按模型改，
// 界面如实标「登记窗口」。
function contextWindowOf(member: MemberRow, modelName?: string): number | null {
if (member.kind === "user" || isImageSeat(member)) return null;
const model = (modelName || selectedModelOf(member) || member.modelName || "")
.toLowerCase();
const option = parseModelOptions(member).find(
(entry) => entry.modelName.toLowerCase() === model,
);
if (option?.contextWindowTokens) return option.contextWindowTokens;
if (member.providerType === "muse") return 8_000; // Hub 派发约 10k 字预算
const name = member.name.toLowerCase();
// 未登记模型保守估：宁可早压缩/早提醒，也不在保护线前溢出。
// 已登记的真实窗口走 modelOptions.contextWindowTokens（上方优先）。
if (member.providerType === "gemini" || model.startsWith("gemini")) return 256_000;
if (model.startsWith("gpt-") || name.includes("openai")) return 128_000;
if (model.startsWith("glm-") || member.providerType === "zhipu") return 128_000;
if (model.startsWith("deepseek") || name.includes("deepseek")) return 128_000;
if (model.startsWith("kimi") || model.startsWith("moonshot")) return 128_000;
if (model.startsWith("claude")) return 200_000;
return 64_000;
}

function windowLabelOf(member: MemberRow, modelName?: string): string {
const window = contextWindowOf(member, modelName);
if (window === null) return "";
const model = modelName || selectedModelOf(member) || member.modelName;
const label = modelOptionFor(member, model)?.label?? model;
return `${vendorName(member)}${label? ` ${label}`: ""} 登记窗口约 ${Math.round(window / 1000)}k`;
}

// 全局圆桌背景（单行）：跨会话注入。读不到时返回空，不阻断发送。
async function loadGlobalContext(ctx: Ctx): Promise<string> {
try {
const [row] = await ctx
.db<typeof schema>()
.select()
.from(schema.globalContext)
.where(eq(schema.globalContext.id, 1))
.limit(1);
return row?.text?? "";
} catch {
return "";
}
}


// ---- 单独模型上下文账本：组装模式开关（接管 / 一键回滚）------
// Wang 2026-12-20 要求不等 20 次自然派发、早点整完单独上下文：
// 历史快照复算 + 零付费模拟组装对比验证后账本正式接管外部座位
// 组装（成员×会话水位/摘要/预算，见 assembleContext 的 ledger
// 选段与 member_session_context 账本行）；旧组装保留，app_meta
// context_assembly_mode=legacy 即一键回滚（上下文面板有入口），
// 改回 ledger 恢复。没写过该键时默认 ledger（已接管）。
type ContextAssemblyMode = "ledger" | "legacy";
async function loadContextAssemblyMode(
  ctx: Ctx,
): Promise<ContextAssemblyMode> {
  try {
    const [row] = await ctx
      .db<typeof schema>()
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, "context_assembly_mode"))
      .limit(1);
    return row?.value === "legacy" ? "legacy" : "ledger";
  } catch {
    return "ledger";
  }
}
async function setContextAssemblyMode(
  ctx: Ctx,
  mode: ContextAssemblyMode,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.appMeta)
    .values({ key: "context_assembly_mode", value: mode })
    .onConflictDoUpdate({
      target: schema.appMeta.key,
      set: { value: mode },
    });
  await db
    .update(schema.memberSessionContext)
    .set({ mode: mode === "ledger" ? "live" : "shadow" })
    .catch(() => undefined);
}

// ---- 成员身份文档与圆桌意识（混合方案）---------------------------
// Wang 实测发现：模型不知道自己在圆桌里开会，会说「你可以把这段
// 发给另一个模型看」，让它生成提示词也是一大堆混着解释。混合
// 方案（2026-12-20 Wang 批准，替代写死身份卡）：每成员一份
// Markdown 身份文档存 DB（members.identity_doc，指挥台可查看
// 编辑、恢复默认），类似 Codex AGENTS.md / Claude CLAUDE.md。
// 外部 API 无状态，派发时文档注入 system 固定前缀（文档本身不
// 含会话名/模型名等易变信息，利于 prompt 缓存；易变信息放文档
// 之后的「本次派发」一行）；Muse 成员有状态，每会话首次派发
// 完整发送、后续增量不重复，文档改过（哈希不一致）下次派发
// 自动补发完整版。生图座位不注入，保持生图 prompt 干净；单聊
// 在「本次派发」行换单聊措辞，不假装全桌可见。
const OUTPUT_NORMS =
  "输出规范：结论先行、简洁直接，少铺垫和套话；交付物（提示词、代码、文案、清单等要被直接拿去用的东西）单独成块、干净完整，解释放块外且只留必要的一两句，让下一位成员能原样取用；篇幅服从任务，简单问题短答，不为显得全面而堆料。Wang 明确要求详细、展开或多版本时，按他的要求来。";

// 默认身份文档：由成员名/角色/账号/座位类型/当前名单生成，
// 不含会话名、模型名、时间等易变信息，保证固定前缀稳定。
// identityDocIsDefault=true 的成员随名/角色/名单变化自动刷新
// （ensureIdentityDocs），用户编辑过的不动。
function defaultIdentityDoc(
  member: MemberRow,
  roster: MemberRow[],
): string {
  const name = vendorName(member);
  const seatKind = member.isHost
    ? "圆桌总管（主持、拆任务、汇总）"
    : isClaudeSeat(member)
      ? "Muse 执行号（经 Hub 派发）"
      : isImageSeat(member)
        ? "生图座位"
        : "外部模型座位";
  // 名单顺序固定（总管→执行号→外部座位），不随调用方传入顺序
  // 变化，保证默认文档哈希稳定、不无故触发 Muse 补发。
  const rosterNames = [...roster]
    .sort(
      (a, b) =>
        rosterRank(a) - rosterRank(b) || a.sortOrder - b.sortOrder || a.id - b.id,
    )
    .filter(
      (row) =>
        row.kind === "ai" && row.enabled && !row.hidden && !row.mergedIntoId,
    )
    .map((row) => `${vendorName(row)}${row.id === member.id ? "（你）" : ""}`);
  const lines = [
    `# 身份文档 · ${name}`,
    "",
    `> 这是你在「CY与AI伙伴们」圆桌空间的身份文档（类似 AGENTS.md）。派发时随材料带上；不要在回复里复述它。`,
    "",
    "## 你是谁",
    `- 名称：${name}${member.name !== name ? `（${member.name}）` : ""}`,
  ];
  if (member.role) lines.push(`- 角色：${member.role}`);
  if (member.accountName) lines.push(`- 账号：${member.accountName}`);
  lines.push(`- 座位：${seatKind}`);
  lines.push(
    "",
    "## 圆桌规矩",
    `- 圆桌由 Wang 指挥，成员有：${rosterNames.length > 0 ? rosterNames.join("、") : `${name}（你）`}。`,
    "- 群聊里所有成员在同一个会话开会：你的发言会原样发进圆桌，Wang 和其他成员都能看到，下一位会直接拿你的发言接着做；你看到的带署名对话原文就是大家共享的同一份材料。",
    "- 不要说「你可以把这段发给另一个模型看」——他们就在桌上、已经能看到；需要谁接着做，就点名说清要交接什么。引用或评价他人观点时点名（如「Gemini 刚才的方案…」），不要含糊说「有人认为」。",
    "- 单聊会话里其他成员不在场：需要其他成员参与时说明建议叫谁、为什么，由 Wang 决定，不要假装已转交。",
    "- 图片文件规矩：看得见图不等于你工作区里有原图文件。派发材料里带「图片文件交付」时，原图已作为附件发到你所在的 Hub 频道，用你 VM 里的 hubctl 端到端取文件：在 workspace 目录运行 python3 ~/your_files/.hub/hubctl.py fetch（若不在该处，试 workspace/your_files/.hub/hubctl.py） <file_id> your_files/<文件名>，下载后校验大小与 sha256，一致后以该文件为唯一参考；任务需要以图为参考生成（生图/视频/改图）时，必须先确认原图文件已落工作区，文件没到或校验不一致就明确报告卡点，禁止按画面描述复刻冒充原图。禁止把文件上传到任何第三方文件托管或生成无密码分享链接转交——文件只经 Hub/圆桌空间/你自己的工作区流转。",
    "",
    "## 输出规范",
    `- ${OUTPUT_NORMS.replace(/^输出规范：/, "")}`,
  );
  return lines.join("\n");
}

// 生效的身份文档：存了就用存的（自定义或已物化的默认版），
// 没存（新成员还没物化）现生成默认版，绝不因文档缺失丢身份。
function effectiveIdentityDoc(
  member: MemberRow,
  roster: MemberRow[],
): string {
  return member.identityDoc.trim()
    ? member.identityDoc
    : defaultIdentityDoc(member, roster);
}

function identityDocHashOf(member: MemberRow, roster: MemberRow[]): string {
  return strongHash(effectiveIdentityDoc(member, roster));
}

// 物化/刷新默认身份文档：ai 成员没有文档时写入默认版；
// isDefault 的随名/角色/名单变化刷新；用户编辑过的不动。
// ensureSeed 每次调用，文档没变时零写入。
async function ensureIdentityDocs(
  ctx: Ctx,
  existing?: MemberRow[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = existing ?? (await db.select().from(schema.members));
  for (const member of rows) {
    if (member.kind !== "ai" || member.mergedIntoId) continue;
    if (!member.identityDocIsDefault && member.identityDoc.trim()) continue;
    const doc = defaultIdentityDoc(member, rows);
    if (doc === member.identityDoc && member.identityDocIsDefault) continue;
    await db
      .update(schema.members)
      .set({
        identityDoc: doc,
        identityDocIsDefault: true,
        identityDocUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.members.id, member.id))
      .catch(() => undefined);
  }
}

// 「本次派发」动态行：会话/单聊或群聊/本次模型/当前名单，
// 放在身份文档之后，不进固定前缀、不破坏 prompt 缓存。
function dispatchContextLine(
  member: MemberRow,
  roster: MemberRow[],
  options?: {
    modelName?: string;
    sessionTitle?: string;
    direct?: boolean;
  },
): string {
  const modelName = options?.modelName || selectedModelOf(member);
  const modelLabel = modelName
    ? (modelOptionFor(member, modelName)?.label ?? modelName)
    : "";
  const sessionText = options?.sessionTitle
    ? `会话「${options.sessionTitle}」`
    : "本会话";
  const rosterNames = roster
    .filter(
      (row) =>
        row.kind === "ai" &&
        row.enabled &&
        !row.hidden &&
        !row.mergedIntoId &&
        !(options?.direct && row.id === member.id),
    )
    .map((row) => `${vendorName(row)}${row.id === member.id ? "（你）" : ""}`);
  const rosterText =
    rosterNames.length > 0 ? rosterNames.join("、") : `${vendorName(member)}（你）`;
  const modelText = modelLabel ? ` · 本次模型 ${modelLabel}` : "";
  return options?.direct
    ? `「本次派发」${sessionText}是你和 Wang 的单聊${modelText}，由 Wang 指挥；圆桌其他成员（${rosterText}）不在这个会话里，你的发言只发在这里。`
    : `「本次派发」${sessionText}是圆桌群聊${modelText}，Wang 指挥，当前成员：${rosterText}。你的回复所有成员都能看到并会直接接着用。`;
}

// 外部座位每次派发的身份注入：完整文档（固定前缀）+ 本次派发
// 动态行。Hub 成员走 assembleHubContext 的首次/增量规则。
function identityInjection(
  member: MemberRow,
  roster: MemberRow[],
  options?: {
    modelName?: string;
    sessionTitle?: string;
    direct?: boolean;
  },
): {
  text: string;
  dynamicText: string;
  mode: "full";
  hash: string;
  chars: number;
} {
  const doc = effectiveIdentityDoc(member, roster);
  return {
    text: doc,
    dynamicText: dispatchContextLine(member, roster, options),
    mode: "full" as const,
    hash: strongHash(doc),
    chars: doc.length,
  };
}

// Hub 仅问题档（底层会话过载）的一句话身份提醒，不算完整
// 文档送达，不记已送达哈希。
function minimalIdentityLine(
  member: MemberRow,
  direct?: boolean,
): string {
  const name = vendorName(member);
  return direct
    ? `「身份提醒」你是「${name}」，这是你和 Wang 在「CY与AI伙伴们」里的单聊，由 Wang 指挥；需要其他成员参与就说明建议叫谁、不要假装已转交。结论先行简洁，交付物单独成块干净可取用，引用他人点名。`
    : `「身份提醒」你是「${name}」，在「CY与AI伙伴们」圆桌开会，Wang 指挥，你的回复所有成员都能看到并会直接接着用，不要说「发给另一个模型看」；结论先行简洁，交付物单独成块干净可取用，引用他人点名。`;
}

// Muse 成员身份文档已送达追踪：app_meta
// identity-doc-sent:<memberId>:<sessionId> = 已完整发送的文档
// 哈希。当前哈希不一致（从没在本会话发过完整版，或文档改过）
// 的成员下次派发强制带完整文档，哪怕是增量派发。
async function identityDocForceIds(
  ctx: Ctx,
  sessionId: number,
  members: MemberRow[],
  roster: MemberRow[],
): Promise<Set<number>> {
  const force = new Set<number>();
  if (members.length === 0) return force;
  try {
    const rows = await ctx
      .db<typeof schema>()
      .select()
      .from(schema.appMeta)
      .where(
        inArray(
          schema.appMeta.key,
          members.map((member) => `identity-doc-sent:${member.id}:${sessionId}`),
        ),
      );
    const sent = new Map(
      rows.map((row) => [
        Number(row.key.split(":")[1] ?? 0),
        row.value,
      ]),
    );
    for (const member of members) {
      if (sent.get(member.id) !== identityDocHashOf(member, roster)) {
        force.add(member.id);
      }
    }
  } catch {
    // 读不到已送达记录就按没发过处理：多带一次完整文档，
    // 好过成员不知道自己是谁。
    for (const member of members) force.add(member.id);
  }
  return force;
}

async function markIdentityDocSent(
  ctx: Ctx,
  memberId: number,
  sessionId: number,
  hash: string,
): Promise<void> {
  if (!hash) return;
  const key = `identity-doc-sent:${memberId}:${sessionId}`;
  await ctx
    .db<typeof schema>()
    .insert(schema.appMeta)
    .values({ key, value: hash })
    .onConflictDoUpdate({ target: schema.appMeta.key, set: { value: hash } })
    .catch(() => undefined);
}

// ---- Skills 技能包 --------------------------------------------------
// 外部文本座位共享的「做事方法」库：内置首批首次加载时种入
// 一次（app_meta 标记，删掉不复活），指挥台可增删改、启停；
// 接力流水线可存为 kind=pipeline 模板复用。发送时按触发词
// 自动匹配或 /skill 手动指定，指令注入组装的 system 并存进
// 发送快照（预览可见）。Muse 座位自带技能、生图座位不吃
// system，都不加载。

function toSkill(row: SkillRow): z.infer<typeof skillSchema> {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    triggers: parseSkillTriggers(row.triggers),
    instructions: row.instructions,
    kind: row.kind,
    pipelineTemplate: row.pipelineTemplate,
    enabled: row.enabled,
    isBuiltin: row.isBuiltin,
    sortOrder: row.sortOrder,
  };
}

async function loadSkills(ctx: Ctx): Promise<SkillRow[]> {
  const db = ctx.db<typeof schema>();
  // 内置首批种入一次：标记在 app_meta，用户删掉内置技能后
  // 不会复活；并发首次加载靠 name 唯一索引兜底不重复。
  try {
    const [seeded] = await db
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, "skills_seeded_v1"))
      .limit(1);
    if (!seeded) {
      for (const [index, builtin] of BUILTIN_SKILLS.entries()) {
        await db
          .insert(schema.skills)
          .values({
            name: builtin.name,
            description: builtin.description,
            triggers: JSON.stringify(builtin.triggers),
            instructions: builtin.instructions,
            kind: "skill",
            enabled: true,
            isBuiltin: true,
            sortOrder: index,
          })
          .catch(() => undefined);
      }
      await db
        .insert(schema.appMeta)
        .values({ key: "skills_seeded_v1", value: new Date().toISOString() })
        .catch(() => undefined);
    }
  } catch {
    // 种入失败不阻断读技能/发送，下次加载再试。
  }
  return db
    .select()
    .from(schema.skills)
    .orderBy(asc(schema.skills.sortOrder), asc(schema.skills.id));
}

type ResolvedSkill = { id: number; name: string; instructions: string };

// 发送时解析这次用哪个技能：手动指定（/skill）优先，指定已
// 删除/停用时回退自动匹配；skillAuto=false（用户在预览处关掉）
// 只认手动指定。自动匹配只看指令文本本身（链步骤只看该步
// 指令，不看上一步成果全文，避免误触发）。
function resolveSkill(
  skills: SkillRow[],
  args: { skillId?: number | null; skillAuto?: boolean; matchText: string },
): ResolvedSkill | null {
  const usable = skills.filter(
    (skill) => skill.kind === "skill" && skill.enabled,
  );
  const explicit =
    args.skillId !== null && args.skillId !== undefined
      ? usable.find((skill) => skill.id === args.skillId)
      : undefined;
  const chosen =
    explicit ??
    (args.skillAuto === false
      ? null
      : matchSkill(
          usable.map((skill) => ({
            ...skill,
            triggers: parseSkillTriggers(skill.triggers),
          })),
          args.matchText,
        ));
  return chosen
    ? { id: chosen.id, name: chosen.name, instructions: chosen.instructions }
    : null;
}

function parseRecallIds(raw: string): number[] {
try {
const parsed: unknown = JSON.parse(raw);
if (Array.isArray(parsed)) {
return [
...new Set(
parsed.filter(
(value): value is number =>
typeof value === "number" && Number.isInteger(value) && value > 0,
),
),
].slice(-8); // 超上限保留最新，不静默丢新钉入
}
} catch {
// Stored value is ours; a parse failure means no recall pending.
}
return [];
}

// 结构化摘要判定：五段标题齐全才算结构化（只标注不拦截，手动
// 编辑的自由文本摘要照常可用）。
function isStructuredSummary(summary: string): boolean {
return ["结论", "决定", "关键数据", "未决问题", "原文锚点"].every((heading) =>
summary.includes(heading),
);
}

const STRUCTURED_SUMMARY_INSTRUCTION =
"摘要必须用结构化五段格式（每段一个标题，标题原样写）：「结论」已经确认的结论与共识；「决定」已经拍板的选择与约束（谁定的、为什么）；「关键数据」数字、链接、文件名、模型名等不能丢的具体值；「未决问题」还没解决/等用户拍板的事；「原文锚点」重要原文出处，逐条写「#消息id 发送者：一句话指代」，方便之后按 id 回读原文。增量更新：已有摘要里仍有效的内容保留合并，只把新增消息并进去，被新消息推翻的旧结论要改掉或注明已推翻，不要整段重写丢掉旧锚点。";

async function recordSummaryVersion(
ctx: Ctx,
args: {
sessionId: number;
summary: string;
upToMessageId: number;
source: string;
requestId?: string | null;
sourceRevision?: number | null;
},
): Promise<number> {
const db = ctx.db<typeof schema>();
const [latest] = await db
.select({ version: schema.summaryVersions.version})
.from(schema.summaryVersions)
.where(eq(schema.summaryVersions.sessionId, args.sessionId))
.orderBy(desc(schema.summaryVersions.version))
.limit(1);
let version = (latest?.version?? 0) + 1;
for (let attempt = 0; attempt < 3; attempt += 1) {
  try {
    await db.insert(schema.summaryVersions).values({
      sessionId: args.sessionId,
      version,
      summary: args.summary,
      upToMessageId: args.upToMessageId,
      source: args.source,
      requestId: args.requestId ?? null,
      sourceRevision: args.sourceRevision ?? 0,
    });
    return version;
  } catch (error) {
    if (!/unique|constraint/i.test(String(error)) || attempt === 2) throw error;
    version += 1;
  }
}
return version;
}

async function latestSummaryVersion(
ctx: Ctx,
sessionId: number,
): Promise<number> {
const [latest] = await ctx
.db<typeof schema>()
.select({ version: schema.summaryVersions.version})
.from(schema.summaryVersions)
.where(eq(schema.summaryVersions.sessionId, sessionId))
.orderBy(desc(schema.summaryVersions.version))
.limit(1);
return latest?.version?? 0;
}

// 真实 usage 回校估算系数：比值钳制 0.5–2 后指数移动平均。
// 只在 API 真实返回 input token 且发送时有估算时更新。
async function calibrateEstimate(
ctx: Ctx,
member: MemberRow,
estimatedTokens: number,
actualInputTokens: number | null,
): Promise<void> {
if (!actualInputTokens || estimatedTokens <= 0) return;
const ratio = Math.min(2, Math.max(0.5, actualInputTokens / estimatedTokens));
const samples = member.usageCalibrationSamples;
const alpha = samples < 5? 0.5: 0.2;
const next =
samples === 0
? ratio
: member.usageCalibration * (1 - alpha) + ratio * alpha;
await ctx
.db<typeof schema>()
.update(schema.members)
.set({
usageCalibration: Math.round(next * 1000) / 1000,
usageCalibrationSamples: samples + 1,
updatedAt: new Date(),
})
.where(eq(schema.members.id, member.id));
}

// 按范围 + 摘要组装一次发送的上下文。history 为该会话全部消息
// （升序，不含当前问题）；系统提示不进模型上下文。组装顺序：
// 全局圆桌背景 → 置顶背景 → 结构化摘要 → 回读原文 → 旧消息索引
// → 对话原文 → 当前问题。assembledText 是等价全文（中转/Hub/
// 预览用），systemContext + contextMessages + currentText 是原生
// 多轮材料（直连按 role 发送）。
function assembleContext(
session: SessionRow,
history: ContextRow[],
options: {
scope: ContextScope;
targetMemberId: number | null;
targetMemberName: string;
currentContent: string;
currentSenderName: string;
currentAttachments?: AttachmentInfo[];
currentQuote?: QuoteRef | null;
currentQuotes?: QuoteRef[] | null;
// 目标成员的视觉支持，决定图片附件占位文案是否诚实。
vision?: VisionSupport;
// 全局圆桌背景（跨会话，调用方从 global_context 读入）。
globalContext?: string;
// 目标成员所选模型的登记窗口与估算校准系数。
windowTokens?: number | null;
calibrationFactor?: number;
// 本次加载的技能包（只给外部文本座位传；指令进 system 首段，
// 快照记 skillId/skillName，发送预览可见用了哪个技能）。
skill?: ResolvedSkill | null;
// 成员身份文档注入（identityInjection 生成）：进 system 首段
// 固定前缀，让模型知道自己是谁、在圆桌开会、发言全桌可见、
// 交付物干净成块。mode/hash/chars 随快照保存供预览与对账。
identity?: {
text: string;
dynamicText?: string;
mode: "full" | "omitted" | "minimal";
hash: string;
chars: number;
};
// 单独上下文账本选段（默认开）：外部无状态座位只发身份文档+
// 背景/置顶+摘要+该成员预算内最近原文+旧消息索引/回读+引用
// 全文，不再每次把摘要后全部原文重发。ledger=false 为旧组装
// （一键回滚 / Hub 内部组装 / 讨论互评等需完整原文的轮次）。
ledger?: boolean;
},
): z.infer<typeof assembledContextSchema> {
const { scope} = options;
const globalContext = (options.globalContext?? "").trim();
const pinnedContext = session.pinnedContext.trim();
const memberIsolated = scope === "member" && options.targetMemberId !== null;
const hasSummary =
scope!== "question" && !memberIsolated && session.contextSummary.trim().length > 0;
const contextSummary = hasSummary? session.contextSummary.trim(): "";
const summaryUpTo = hasSummary? session.summaryUpToMessageId: null;

let rows = history.filter(
(row) =>
row.senderType!== "system" &&
// 自主讨论的内部派发指令不进上下文：成员看的是话题、主持人
// 开场/短评与彼此发言原文，指令本身只在发送预览里可查。
!(row.senderType === "user" && row.roundKind === "discussion"),
);
if (scope === "question") {
rows = [];
} else {
if (summaryUpTo!== null && !memberIsolated) {
rows = rows.filter((row) => row.id > summaryUpTo);
}
if (scope === "member" && options.targetMemberId!== null) {
const targetId = options.targetMemberId;
rows = rows.filter(
(row) =>
row.memberId === targetId ||
(row.senderType === "user" &&
parseTargetIds(row.targetMemberIds).includes(targetId)),
);
}
}

// 账本原文预算（每成员按登记窗口派生）：窗口的约 6%，夹在
// 12k–24k token；没登记窗口按 16k。用户把提醒阈值调得更低时
// 以提醒阈值为准（不低于 8k）。短会话原文总量在预算内时与旧
// 组装完全一致；长会话只带最近尾巴，更早的由摘要+索引+回读
// 覆盖——这正是「不用每次那么多输入」的来源。
const ledgerEnabled = options.ledger !== false && scope !== "question";
const ledgerBudget = ledgerEnabled
? Math.min(
Math.max(
8000,
Math.min(
24000,
Math.max(
12000,
Math.floor((options.windowTokens ?? 266666) * 0.06),
),
),
),
Math.max(8000, session.contextWarnTokens),
)
: null;
const rowText = (row: ContextRow): string => {
const base = `${row.senderName}：${quoteLinesOfRow(row)}${row.content}`;
const blocks = (row.attachments?? []).map((attachment) =>
attachmentBlock(attachment, options.vision?? "unknown"),
);
return blocks.length > 0? `${base}\n${blocks.join("\n")}`: base;
};

// 账本选段：从最新往回装原文进预算（至少保留最近 8 条，保证
// 指代链不断；单条超预算也保留最新一条）。被省略的更早原文
// 进旧消息索引，模型需要细节写 [[回读:#id]] 下一轮补原文；
// 用户引用某条时引用全文单独带上（见 currentText），不依赖
// 它是否还在尾巴里。
let ledgerOmittedRows: ContextRow[] = [];
if (ledgerEnabled && ledgerBudget !== null && rows.length > 8) {
let used = 0;
let keepFrom = rows.length;
for (let i = rows.length - 1; i >= 0; i -= 1) {
const row = rows[i];
if (!row) continue;
const cost =
estimateTokens(rowText(row)) +
(row.attachments ?? []).reduce(
(sum, attachment) =>
sum +
(attachment.kind === "image"
? 1000
: attachment.kind === "file"
? 200
: 0),
0,
);
const keptCount = rows.length - keepFrom;
if (keptCount >= 8 && used + cost > ledgerBudget) break;
used += cost;
keepFrom = i;
}
if (keepFrom > 0) {
ledgerOmittedRows = rows.slice(0, keepFrom);
rows = rows.slice(keepFrom);
}
}

// 回读原文：模型上轮写 [[回读:#id]] 或用户钉入的旧消息，这次
// 把原文补进来（已在本次原文范围内的不重复补）。每条截 4000
// 字防爆窗，截了如实标注。
const recallIds = scope === "question" ? [] : parseRecallIds(session.recallMessageIds);
const inRows = new Set(rows.map((row) => row.id));
const recallRows = history.filter(
(row) =>
recallIds.includes(row.id) &&
row.senderType!== "system" &&
!inRows.has(row.id) &&
(!memberIsolated ||
  row.memberId === options.targetMemberId ||
  (row.senderType === "user" &&
    parseTargetIds(row.targetMemberIds).includes(options.targetMemberId ?? -1))),
);
const recallText =
recallRows.length > 0
? `「回读原文（按上轮请求/用户钉入补入的旧消息原文）」\n${recallRows
.map((row) => {
const text = rowText(row);
return `#${row.id} ${text.length > 4000? `${text.slice(0, 4000)}…（原文较长，截取前 4000 字）`: text}`;
})
.join("\n\n")}`
: "";

// 旧消息索引：摘要覆盖范围的目录（id + 发送者 + 首句），模型
// 需要细节时在回复末尾写 [[回读:#id]]，下一轮自动补原文；
// 不需要就不用写。只在有摘要时给（没压缩时原文都在）。
const coveredRows =
summaryUpTo!== null && !memberIsolated
? history.filter(
(row) => row.senderType!== "system" && row.id <= summaryUpTo,
)
: [];
const indexSource = [
...new Map(
[...coveredRows, ...ledgerOmittedRows].map((row) => [row.id, row]),
).values(),
].sort((a, b) => a.id - b.id);
const indexRows = indexSource.slice(-120);
const indexText =
indexRows.length > 0
? `「旧消息索引（更早原文目录：${ledgerOmittedRows.length > 0 ? `其中 ${ledgerOmittedRows.length} 条超出你的原文预算未逐字发送` : "已被摘要覆盖"}${indexSource.length > indexRows.length ? `，共 ${indexSource.length} 条，只列最近 ${indexRows.length} 条` : ""}）」\n${indexRows
.map(
(row) =>
`#${row.id} ${row.senderName}：${row.content.replace(/\s+/g, " ").slice(0, 36)}`,
)
.join("\n")}\n若摘要不足以回答、需要某条旧消息原文细节，在回复末尾单独写一行 [[回读:#消息id]]（可多条，每条一行），下一轮会把原文补进上下文；不要凭摘要编造原文细节。`
: "";

// Prompt caching 前缀顺序：全局背景 → 稳定身份文档 → 置顶 →
// 摘要 → 动态尾部（本次派发行/技能/回读/索引）。
const systemParts: string[] = [];
if (globalContext) {
systemParts.push(`「圆桌背景（全局，跨会话始终有效）」\n${globalContext}`);
}
if (options.identity?.text) {
systemParts.push(options.identity.text);
}
if (pinnedContext) {
systemParts.push(`「置顶背景（用户钉住，始终有效）」\n${pinnedContext}`);
}
if (contextSummary) {
systemParts.push(
`「早期对话摘要（已压缩${summaryUpTo !== null ? `，覆盖至消息 #${summaryUpTo}` : ""}；原始记录仍在圆桌界面里）」\n${contextSummary}`,
);
}
if (options.identity?.dynamicText) {
systemParts.push(options.identity.dynamicText);
}
if (options.skill) {
systemParts.push(skillSystemText(options.skill));
}
if (recallText) systemParts.push(recallText);
if (indexText) systemParts.push(indexText);

const parts: string[] = [...systemParts];
if (rows.length > 0) {
parts.push(
`「对话原文（${scopeLabel(scope)}，按时间顺序）」\n${rows.map(rowText).join("\n\n")}`,
);
}
const currentAttachments = options.currentAttachments?? [];
const currentQuoteInputs = (
options.currentQuotes && options.currentQuotes.length > 0
? options.currentQuotes
: options.currentQuote
? [options.currentQuote]
: []
).slice(0, MAX_QUOTES);
// Codex 式多引用：每条被引用消息在历史里就整条带上全文（摘录
// 只是划选/开头）；单条上限 6000 字，多条时总预算约 16000 字
// 均分（至少 1500/条），截取如实标注。全部引用的图片附件一并
// 进附件集合，视觉座位能看到每张原图。
const perQuoteCap =
currentQuoteInputs.length <= 1
? 6000
: Math.max(1500, Math.min(6000, Math.floor(16000 / currentQuoteInputs.length)));
const quotedRows = currentQuoteInputs.flatMap((input) => {
const row = history.find((entry) => entry.id === input.messageId);
return row ? [row] : [];
});
const currentQuotes = currentQuoteInputs.map((input) => {
const quotedRow = history.find((row) => row.id === input.messageId);
const raw = quotedRow ? rowText(quotedRow) : "";
return {
...input,
fullText:
raw.length > perQuoteCap
? `${raw.slice(0, perQuoteCap)}…（被引用消息较长，截取前 ${perQuoteCap} 字）`
: raw,
};
});
const currentQuote = currentQuotes[0] ?? null;
let currentText = "";
if (options.currentContent || currentAttachments.length > 0 || currentQuote) {
const blocks = currentAttachments.map((attachment) =>
attachmentBlock(attachment, options.vision?? "unknown"),
);
const quoteBlock = quoteBlocksText(currentQuotes);
currentText = `${quoteBlock}${options.currentSenderName}：${options.currentContent}${
blocks.length > 0? `\n${blocks.join("\n")}`: ""
}`;
parts.push(`「用户当前问题（原文，未改写）」\n${currentText}`);
}
const allAttachments = [
...new Map(
[
...rows.flatMap((row) => row.attachments?? []),
...recallRows.flatMap((row) => row.attachments ?? []),
...quotedRows.flatMap((row) => row.attachments ?? []),
...currentAttachments,
].map((attachment) => [attachment.id, attachment]),
).values(),
];
const assembledText = parts.join("\n\n");
// 图片按约 1000 token/张、未提取文件按约 200 token/个粗估，
// 文本附件正文已在组装文本里计入。
const estimatedTokens =
estimateTokens(assembledText) +
allAttachments.reduce(
(sum, attachment) =>
sum + (attachment.kind === "image"? 1000: attachment.kind === "file"? 200: 0),
0,
);
const calibrationFactor = options.calibrationFactor?? 1;
return {
memberId: options.targetMemberId,
memberName: options.targetMemberName,
contextScope: scope,
pinnedContext,
contextSummary,
summaryUpToMessageId: summaryUpTo,
contextMessages: rows.map((row) => ({
id: row.id,
memberId: row.memberId,
senderName: row.senderName,
senderType: row.senderType,
content: row.content,
createdAt: row.createdAt.toISOString(),
text: rowText(row),
})),
messageCount: rows.length,
summaryChars: contextSummary.length,
pinnedChars: pinnedContext.length,
estimatedTokens,
assembledText,
attachments: allAttachments,
quote: currentQuote,
quotes: currentQuotes,
route: "api" as const,
trimNote: "",
globalContext,
globalChars: globalContext.length,
recallMessageIds: recallRows.map((row) => row.id),
recallText,
indexText,
indexCount: indexRows.length,
windowTokens: options.windowTokens?? null,
calibratedEstimatedTokens: Math.round(estimatedTokens * calibrationFactor),
systemContext: systemParts.join("\n\n"),
currentText,
currentAttachmentIds: currentAttachments.map((attachment) => attachment.id),
nativeRoleCount: rows.length + (currentText? 1: 0),
skillId: options.skill?.id ?? null,
skillName: options.skill?.name ?? "",
hubDispatchMode: "" as const,
hubSinceMessageId: null,
identityDocMode: options.identity?.mode ?? ("" as const),
identityDocHash: options.identity?.hash ?? "",
identityDocChars: options.identity?.chars ?? 0,
assemblyMode: ledgerEnabled ? ("ledger" as const) : ("legacy" as const),
ledgerBudgetTokens: ledgerBudget,
ledgerOmittedCount: ledgerOmittedRows.length,
ledgerOmittedUpToMessageId:
ledgerOmittedRows[ledgerOmittedRows.length - 1]?.id ?? null,
sharedExceptions: [
  ...(globalContext ? ["全局圆桌背景"] : []),
  ...(pinnedContext ? ["置顶背景"] : []),
  ...(currentQuotes.length > 0 ? [`用户主动引用 ${currentQuotes.length} 条`] : []),
  ...(memberIsolated ? ["仅相关：共享摘要与他人索引/回读已隔离"] : []),
],
estimatedOutputTokens: Math.min(8000, Math.max(800, Math.round(estimatedTokens * 0.35))),
reservedTokens: estimatedTokens + Math.min(8000, Math.max(800, Math.round(estimatedTokens * 0.35))),
};
}

function contextInfoOf(
session: SessionRow,
history: ContextRow[],
extras?: {
globalContext?: string;
members?: MemberRow[];
summaryVersion?: number;
assemblyMode?: ContextAssemblyMode;
},
): z.infer<typeof contextInfoSchema> {
const nonSystem = history.filter(
(row) => row.senderType!== "system" &&!(row as { supersededAt?: Date | null}).supersededAt,
);
const globalContext = extras?.globalContext?? "";
// 校准系数与最小窗口取已接入外部文本座位的平均/最小；没有
// 样本时系数 1（未校准），如实标样本数。
const externalText = (extras?.members?? []).filter(
(member) =>
isExternalConnected(member) &&!isImageSeat(member) && member.enabled &&!member.hidden,
);
const sampled = externalText.filter(
(member) => member.usageCalibrationSamples > 0,
);
const calibrationFactor =
sampled.length > 0
? sampled.reduce((sum, member) => sum + member.usageCalibration, 0) /
sampled.length
: 1;
const calibrationSamples = sampled.reduce(
(sum, member) => sum + member.usageCalibrationSamples,
0,
);
let minWindowTokens: number | null = null;
let minWindowLabel = "";
for (const member of externalText) {
const window = contextWindowOf(member);
if (window!== null && (minWindowTokens === null || window < minWindowTokens)) {
minWindowTokens = window;
minWindowLabel = windowLabelOf(member);
}
}
const assembled = assembleContext(session, history, {
scope: session.contextScope,
targetMemberId: null,
targetMemberName: "",
currentContent: "",
currentSenderName: "Wang",
globalContext,
windowTokens: minWindowTokens,
calibrationFactor,
// 身份文档每份外部组装都有，估算里按一位代表成员计入，
 // 圆环不低估。
identity: externalText[0]
? identityInjection(externalText[0], extras?.members ?? [], {
sessionTitle: session.title,
direct: session.directMemberId === externalText[0].id,
})
: undefined,
ledger: (extras?.assemblyMode ?? "ledger") === "ledger",
});
// 压缩触发叠加窗口保护：有效压缩线 = min(用户阈值, 最小窗口
// 的 80%)；阈值本身不改，窗口更大时仍按用户阈值。
const effectiveCompact =
minWindowTokens!== null
? Math.min(session.contextCompactTokens, Math.floor(minWindowTokens * 0.8))
: session.contextCompactTokens;
const calibrated = assembled.calibratedEstimatedTokens;
const level =
calibrated >= effectiveCompact
? "compact"
: calibrated >= session.contextWarnTokens
? "warn"
: "ok";
return {
sessionId: session.id,
contextScope: session.contextScope,
pinnedContext: session.pinnedContext,
contextSummary: session.contextSummary,
summaryUpToMessageId: session.summaryUpToMessageId,
summaryUpdatedAt: session.summaryUpdatedAt
? session.summaryUpdatedAt.toISOString()
: null,
summaryStatus: session.summaryStatus,
warnTokens: session.contextWarnTokens,
compactTokens: session.contextCompactTokens,
messageCount: nonSystem.length,
historyEstimatedTokens: nonSystem.reduce(
(sum, row) => sum + messageTokens(row),
0,
),
assembledEstimatedTokens: assembled.estimatedTokens,
assembledMessageCount: assembled.messageCount,
// 构成按本次实际组装算（scope=question 时摘要不进组装，就不报
// 摘要量），面板各段与圆环/标题同一组装、同一口径。
summaryEstimatedTokens: estimateTokens(assembled.contextSummary),
pinnedEstimatedTokens: estimateTokens(assembled.pinnedContext),
level,
needsCompaction: level === "compact" && session.contextScope!== "question",
globalContext,
globalEstimatedTokens: estimateTokens(assembled.globalContext),
recallMessageIds: parseRecallIds(session.recallMessageIds),
summaryVersion: extras?.summaryVersion?? 0,
calibrationFactor: Math.round(calibrationFactor * 100) / 100,
calibrationSamples,
calibratedAssembledTokens: calibrated,
minWindowTokens,
minWindowLabel,
assembledOriginalTokens: estimateTokens(
assembled.contextMessages.map((row) => row.text).join("\n\n"),
),
assembledIndexTokens: estimateTokens(assembled.indexText),
assembledRecallTokens: estimateTokens(assembled.recallText),
assembledAttachmentTokens: assembled.attachments.reduce(
(sum, attachment) =>
sum +
(attachment.kind === "image" ? 1000 : attachment.kind === "file" ? 200 : 0),
0,
),
assembledAttachmentCount: assembled.attachments.length,
assembledIdentityTokens: estimateTokens(
  assembled.identityDocChars > 0 ? "x".repeat(assembled.identityDocChars) : "",
),
assemblyMode: extras?.assemblyMode ?? "ledger",
ledgerOmittedCount: assembled.ledgerOmittedCount,
};
}

// getState 上下文估算缓存：轮询时不重读全量历史。键必须覆盖
// contextInfoOf 的全部输入，任一变化立即失效、绝不显示旧估算：
// 消息聚合（条数/最大 id/正文总长/修订和，新消息、编辑、撤回、
// 删除都会变）+ 附件聚合 + 会话摘要/置顶/回读/阈值/范围 +
// 全局背景 + 组装模式 + 摘要版本 + 成员校准/窗口/身份文档指纹。
// 拿不准的输入一律进键；缓存只省 loadSessionHistory+组装估算。
const contextInfoCache = new Map<string, z.infer<typeof contextInfoSchema>>();
function contextFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}
async function cachedContextInfo(
  ctx: Ctx,
  session: SessionRow,
  members: MemberRow[],
): Promise<z.infer<typeof contextInfoSchema>> {
  const db = ctx.db<typeof schema>();
  const [messageAgg] = await db.all<{ n: number; maxId: number; contentChars: number; revisionSum: number; senderChars: number }>(
    sql`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS maxId, COALESCE(SUM(length(content)), 0) AS contentChars, COALESCE(SUM(revision), 0) AS revisionSum, COALESCE(SUM(length(sender_name)), 0) AS senderChars FROM messages WHERE session_id = ${session.id} AND superseded_at IS NULL`,
  );
  const [attachmentAgg] = await db.all<{ n: number; maxId: number; sizeSum: number; nameChars: number; textChars: number }>(
    sql`SELECT COUNT(*) AS n, COALESCE(MAX(a.id), 0) AS maxId, COALESCE(SUM(a.size_bytes), 0) AS sizeSum, COALESCE(SUM(length(a.filename)), 0) AS nameChars, COALESCE(SUM(length(a.text_content)), 0) AS textChars FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.session_id = ${session.id} AND m.superseded_at IS NULL`,
  );
  const [globalContext, summaryVersion, assemblyMode] = await Promise.all([
    loadGlobalContext(ctx),
    latestSummaryVersion(ctx, session.id),
    loadContextAssemblyMode(ctx),
  ]);
  const memberFingerprint = members
    .map((member) => [
      member.id, member.name, member.role, member.providerType,
      member.modelName, member.selectedModel, member.accountName ?? "",
      member.enabled ? 1 : 0, member.hidden ? 1 : 0, member.isHost ? 1 : 0,
      member.connectionStatus, member.usageCalibration,
      member.usageCalibrationSamples,
      contextFingerprint(member.identityDoc ?? ""),
      member.updatedAt.getTime(),
    ].join(":"))
    .join("|");
  const key = [
    session.id, session.title, session.directMemberId ?? "",
    session.modelSelections, contextFingerprint(session.pinnedContext),
    contextFingerprint(session.contextSummary),
    session.summaryUpToMessageId ?? "",
    session.summaryUpdatedAt?.getTime() ?? "",
    session.summaryStatus, session.summarySourceRevision ?? 0,
    session.contextScope, session.contextWarnTokens,
    session.contextCompactTokens, session.recallMessageIds,
    session.updatedAt.getTime(),
    messageAgg?.n ?? 0, messageAgg?.maxId ?? 0,
    messageAgg?.contentChars ?? 0, messageAgg?.revisionSum ?? 0,
    messageAgg?.senderChars ?? 0,
    attachmentAgg?.n ?? 0, attachmentAgg?.maxId ?? 0,
    attachmentAgg?.sizeSum ?? 0, attachmentAgg?.nameChars ?? 0,
    attachmentAgg?.textChars ?? 0,
    contextFingerprint(globalContext), summaryVersion, assemblyMode,
    contextFingerprint(memberFingerprint),
  ].join("#");
  const cached = contextInfoCache.get(key);
  if (cached) {
    // LRU：命中移到最新，容量上限 50 个会话量级。
    contextInfoCache.delete(key);
    contextInfoCache.set(key, cached);
    return JSON.parse(JSON.stringify(cached)) as z.infer<typeof contextInfoSchema>;
  }
  const history = await loadSessionHistory(ctx, session.id);
  const info = contextInfoOf(session, history, {
    globalContext,
    members,
    summaryVersion,
    assemblyMode,
  });
  contextInfoCache.set(key, info);
  while (contextInfoCache.size > 50) {
    const oldest = contextInfoCache.keys().next().value;
    if (oldest === undefined) break;
    contextInfoCache.delete(oldest);
  }
  return JSON.parse(JSON.stringify(info)) as z.infer<typeof contextInfoSchema>;
}

// 压缩切点：摘要覆盖到哪条为止、之后保留多少原文。自动压缩保留
// 最近约 16k 估算 token 的原文（至少 6 条）；手动压缩保留最近约
// 三分之一（6–20 条），短会话也能主动压。没有可压的早期消息时
// 返回 null。
function compactionCutoff(
  session: SessionRow,
  history: ContextRow[],
  mode: "auto" | "manual",
): { upToMessageId: number; rows: ContextRow[]; keptCount: number } | null {
  let rows = history.filter((row) => row.senderType !== "system");
  if (session.summaryUpToMessageId !== null && session.contextSummary.trim()) {
    rows = rows.filter((row) => row.id > (session.summaryUpToMessageId ?? 0));
  }
  if (rows.length <= 6) return null;
  let keepStart: number;
  if (mode === "manual") {
    const keep = Math.min(20, Math.max(6, Math.ceil(rows.length / 3)));
    keepStart = rows.length - keep;
  } else {
    let keptTokens = 0;
    keepStart = rows.length;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (!row) break;
      const keptCount = rows.length - keepStart;
      if (keptCount >= 6 && keptTokens + messageTokens(row) > 12000) break;
      keptTokens += messageTokens(row);
      keepStart = i;
    }
  }
  if (keepStart <= 0) return null;
  const cutoffRow = rows[keepStart - 1];
  if (!cutoffRow) return null;
  return {
    upToMessageId: cutoffRow.id,
    rows: rows.slice(0, keepStart),
    keptCount: rows.length - keepStart,
  };
}


// ---- 生图座位提示词提炼 ----------------------------------------------
// 直连生图 API 没有推理能力：把会话原文/组装上下文整包当 prompt
// 喂过去，只会把讨论和提问句画进图里（2026-12-19 实证：46 条
// 原文 46232 字快照下，Gemini 生图出无人笔记本桌面、OpenAI 生图
// 把「我们3个可以一起」画成三人海报，且无视 4:5 竖版半身）。
// 生图座位派发前必须提炼成一条干净 prompt：用户当前消息本身是
// 明确提示词就原样用；「按上面/GPT 的提示词生成」这类引用式指
// 令，从最近成员消息里提取最新、最完整的那份明确生图提示词
// （代码块/标注为提示词的段落，含负向提示词）；找不到就只用
// 用户当前消息原文，绝不回退整包上下文。画幅从指令/提示词解析
// 并传给生图 API；实际 prompt 存进发送快照，预览可核对。
type ImagePromptPlan = {
  prompt: string;
  source: "user" | "extracted" | "fallback";
  sourceLabel: string;
  aspectLabel: string;
  openAiSize: string;
  geminiAspectRatio: string | null;
  requestedCount: number;
  note: string;
};

const IMAGE_PROMPT_CUES =
  /提示词|prompt|画面|构图|光影|负向|negative|竖版|横版|半身|全身|定妆|写实|摄影|镜头|背景|服装|发型|耳饰|aspect|--ar|\d+\s*[:：]\s*\d+/i;

function stripSeatMentions(text: string): string {
  return text
    .replace(
      /@(OpenAI|Gemini|GLM|DeepSeek|Muse|智谱)?\s*(生图|执行[一二三四五六七八九十\d]+号|总管)?/gi,
      " ",
    )
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function parseImageAspect(
  userText: string,
  promptText: string,
): { label: string; openAiSize: string; geminiAspectRatio: string | null } {
  const ratioOf = (text: string): [number, number] | null => {
    const match = text.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/);
    if (!match) return null;
    const w = Number(match[1]);
    const h = Number(match[2]);
    return w > 0 && h > 0 && w <= 21 && h <= 21 ? [w, h] : null;
  };
  const ratio = ratioOf(userText) ?? ratioOf(promptText);
  const portraitCue = /竖版|竖屏|半身|上半身|头顶至腰部|腰部以上|portrait/i.test(
    `${userText} ${promptText.slice(0, 600)}`,
  );
  const landscapeCue = /横版|横屏|landscape/i.test(userText);
  const supported: [number, number][] = [
    [1, 1], [2, 3], [3, 2], [3, 4], [4, 3], [4, 5],
    [5, 4], [9, 16], [16, 9], [21, 9],
  ];
  if (ratio) {
    const [w, h] = ratio;
    const nearest = supported.reduce((best, candidate) =>
      Math.abs(candidate[0] / candidate[1] - w / h) <
      Math.abs(best[0] / best[1] - w / h)
        ? candidate
        : best,
    );
    return {
      label: `${w}:${h}${h > w ? " 竖版" : w > h ? " 横版" : " 方形"}`,
      openAiSize: h > w ? "1024x1536" : w > h ? "1536x1024" : "1024x1024",
      geminiAspectRatio: `${nearest[0]}:${nearest[1]}`,
    };
  }
  if (portraitCue && !landscapeCue) {
    return {
      label: "4:5 竖版",
      openAiSize: "1024x1536",
      geminiAspectRatio: "4:5",
    };
  }
  if (landscapeCue) {
    return {
      label: "16:9 横版",
      openAiSize: "1536x1024",
      geminiAspectRatio: "16:9",
    };
  }
  return { label: "方形", openAiSize: "1024x1024", geminiAspectRatio: "1:1" };
}

type PromptCandidate = {
  text: string;
  label: string;
  messageId: number;
  senderName: string;
  score: number;
};

function promptCandidatesFromMessage(row: {
  id: number;
  senderName: string;
  content: string;
}): PromptCandidate[] {
  const candidates: PromptCandidate[] = [];
  const content = row.content;
  const push = (raw: string, label: string) => {
    const text = raw
      .replace(/^```[a-zA-Z]*\n?/, "")
      .replace(/```$/, "")
      .trim();
    if (text.length < 60 || text.length > 6000) return;
    if (!IMAGE_PROMPT_CUES.test(text)) return;
    let score = Math.min(text.length, 2000) / 20;
    if (/最终|定稿/.test(label)) score += 60;
    if (/优化/.test(label)) score += 35;
    if (/英文版|中文版|完整|直接喂|可直接复制/.test(label)) score += 30;
    // 负向提示词只能作附带，不能单独当正向 prompt 选中。
    if (/负向|negative/i.test(label)) score -= 120;
    if (/参数与出图建议|出图建议/.test(text)) score -= 60;
    if (/半身/.test(text)) score += 15;
    if (/负向|negative/i.test(text)) score += 15;
    if (/\d+\s*[:：]\s*\d+/.test(text)) score += 10;
    if (/结论|共识|第一轮|讨论/.test(text.slice(0, 80))) score -= 40;
    candidates.push({
      text,
      label,
      messageId: row.id,
      senderName: row.senderName,
      score,
    });
  };
  // 代码块：成员给提示词最常见的形态，块前一行常是标注。
  for (const match of content.matchAll(/```[a-zA-Z]*\n([\s\S]*?)```/g)) {
    const before = content.slice(Math.max(0, match.index - 200), match.index);
    const labelLine =
      before
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !/^```/.test(line))
        .pop() ?? "";
    push(match[1] ?? "", labelLine);
  }
  // 标注段落：「最终优化版提示词：…」「提示词如下」后的段落块。
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!/(提示词|prompt)/i.test(line) || line.length > 80) continue;
    if (/```/.test(line)) continue;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length && block.join("\n").length < 4000; j += 1) {
      const next = lines[j] ?? "";
      // 段落里出现代码块就停：代码块本身已是候选，避免把负向块
      // 与后面的参数建议拼成一条假 prompt。
      if (/^```/.test(next.trim())) break;
      if (/^#{1,6}\s/.test(next) || /^\*\*[^*]{2,40}\*\*[：:]?\s*$/.test(next)) {
        if (block.length > 0) break;
        continue;
      }
      block.push(next);
    }
    push(block.join("\n"), line);
    // 同行冒号后直接跟提示词正文。
    const inline = line.split(/[：:]/).slice(1).join("：").trim();
    if (inline.length >= 60) push(inline, line);
  }
  return candidates;
}

function extractImagePromptPlan(
  history: { id: number; senderType: string; senderName: string; content: string }[],
  userContent: string,
  quoteExcerpt = "",
  quoteMessageId: number | null = null,
  // 多引用：全部被引用消息都作高优先候选（不只第一条）。
  quotes: QuoteRef[] = [],
): ImagePromptPlan {
  const quotedIds = new Set<number>([
    ...(quoteMessageId !== null ? [quoteMessageId] : []),
    ...quotes.map((quote) => quote.messageId),
  ]);
  const cleanedUser = stripSeatMentions(userContent);
  // 引用式指令：「根据建议，帮我再生成一版」+ 引用了成员消息
  // （2026-12-20 实证：旧规则不认「建议」、引用只传截断开头，
  // 生图座位把引用开头拼短句当 prompt 发了、画幅还变方形）。
  // 用户明确引用了某条消息且自己只写短指令时，提示词从被引用
  // 消息里提炼并优先于会话里其他候选；自己写了完整提示词
  // （长且带画面词）时仍以自己写的为准，引用只作背景。
  const ownExplicitPrompt =
    cleanedUser.length >= 120 && IMAGE_PROMPT_CUES.test(cleanedUser);
  const referenceStyle =
    /(按|根据|照着|用|依照).{0,24}(上面|上文|刚才|之前|提示词|gpt|openai|gemini|内容|方案|建议|意见|要求|定稿|最终)/i.test(
      cleanedUser,
    ) ||
    /(上面|刚才|之前|那份|这个|这份).{0,12}(提示词|方案|内容|建议|要求)/.test(cleanedUser) ||
    /提示词/.test(cleanedUser) ||
    /你们.{0,8}(可以|能).{0,12}生成/.test(cleanedUser) ||
    ((quotedIds.size > 0 || quoteExcerpt.trim().length > 0) &&
      !ownExplicitPrompt);
  const wantsGpt = /gpt|openai/i.test(cleanedUser);
  const wantsGemini = /gemini/i.test(cleanedUser);
  let prompt = "";
  let source: ImagePromptPlan["source"] = "fallback";
  let sourceLabel = "用户当前消息原文";
  if (referenceStyle) {
    const candidates: PromptCandidate[] = [];
    // 用户划选引用的摘录本身可能就是一段提示词，作高优先候选；
    // 多引用时每条摘录都算。
    const excerptCandidates =
      quotes.length > 0
        ? quotes
        : quoteExcerpt.trim()
          ? [{ messageId: quoteMessageId ?? 0, senderName: "引用", excerpt: quoteExcerpt }]
          : [];
    for (const quote of excerptCandidates) {
      if (quote.excerpt.trim().length < 60) continue;
      for (const candidate of promptCandidatesFromMessage({
        id: quote.messageId,
        senderName: "引用",
        content: quote.excerpt,
      })) {
        candidates.push({ ...candidate, score: candidate.score + 200 });
      }
    }
    const unseenQuoted = new Set(quotedIds);
    let quoteSeen = unseenQuoted.size === 0;
    for (const row of [...history].reverse()) {
      const isQuoted = quotedIds.has(row.id);
      if (isQuoted) {
        unseenQuoted.delete(row.id);
        quoteSeen = unseenQuoted.size === 0;
      }
      if (row.senderType !== "member" && !isQuoted) continue;
      for (const candidate of promptCandidatesFromMessage(row)) {
        let score = candidate.score;
        // 被用户明确引用的消息优先于一切历史候选。
        if (isQuoted) score += 250;
        // 越新越优先；用户点名 GPT/Gemini 的版本额外加权。
        score += Math.max(0, 40 - (history.length - history.indexOf(row)));
        if (wantsGpt && /gpt|openai/i.test(`${candidate.label} ${row.senderName}`)) {
          score += 50;
        }
        if (wantsGemini && /gemini/i.test(`${candidate.label} ${row.senderName}`)) {
          score += 50;
        }
        if (/半身/.test(cleanedUser) && /半身/.test(candidate.text)) score += 25;
        candidates.push({ ...candidate, score });
      }
      if (candidates.length >= 12 && quoteSeen) break;
    }
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (best) {
      prompt = best.text
        .split(/\*\*参数与出图建议\*\*/)[0]
        ?.trim()
        .slice(0, 4000) ?? "";
      const negative = candidates.find(
        (candidate) =>
          candidate.messageId === best.messageId &&
          /负向|negative/i.test(candidate.label) &&
          !/负向|negative/i.test(prompt.slice(-200)),
      );
      if (negative) {
        prompt = `${prompt}\n负向提示词：${negative.text.replace(/```/g, "").trim().slice(0, 800)}`;
      } else {
        const sourceRow = history.find((row) => row.id === best.messageId);
        const negativeBlock = sourceRow?.content.match(
          /负向提示词[\s\S]*?```[a-zA-Z]*\n([\s\S]*?)```/,
        );
        if (negativeBlock?.[1]) {
          prompt = `${prompt}\n负向提示词：${negativeBlock[1].trim().slice(0, 800)}`;
        }
      }
      if (/半身/.test(cleanedUser) && /全身|乐福鞋|西装裤|脚穿/.test(prompt)) {
        // 全身版提示词改半身：删掉裤鞋/脚部/全身构图句并改写
        // 全身措辞，不留互相矛盾的构图要求给生图模型猜。
        prompt = prompt
          .split(/(?<=[。；])/)
          .filter(
            (sentence) =>
              !/西装裤|乐福鞋|脚穿|从头到脚|头顶与脚底|全身自然直立|完整全身/.test(
                sentence,
              ),
          )
          .join("")
          .replace(/全身写实定妆照/g, "半身写实定妆照")
          .replace(/全身/g, "半身")
          .replace(/full-body/gi, "half-body")
          .replace(/full body/gi, "half body");
        prompt = `${prompt.trim()}\n构图：半身定妆，腰部以上入镜。`;
      }
      if (quotedIds.has(best.messageId) && cleanedUser) {
        // 引用要求里可能混着视频/动态测试等非生图步骤：本次只
        // 做图片部分，用户短指令原样附上定范围。
        prompt = `${prompt.trim()}\n用户本次指令：${cleanedUser}。只生成一张图片；引用要求中涉及视频或动态测试的步骤本次不执行，只做其中图片生成部分，参考图见随附图片。`;
      }
      source = "extracted";
      sourceLabel =
        quotedIds.has(best.messageId)
          ? `提炼自引用的 ${best.senderName} 消息 #${best.messageId} 的要求${best.label ? `（${best.label.replace(/[*#]/g, "").slice(0, 40)}）` : ""}`
          : `提炼自 ${best.senderName} 的提示词（消息 #${best.messageId}${best.label ? `，${best.label.replace(/[*#]/g, "").slice(0, 40)}` : ""}）`;
    }
  }
  if (!prompt) {
    // 绝不拿引用摘录的截断开头当 prompt（那是讨论原文，不是
    // 画面描述）；提炼不到就只用用户当前指令并如实标注。
    prompt = cleanedUser;
    source = referenceStyle ? "fallback" : "user";
    sourceLabel = referenceStyle
      ? "未找到明确提示词，只用用户当前消息原文"
      : "用户当前消息原文（明确提示词，原样使用）";
  }
  if (!prompt) prompt = "根据参考图生成一张图片";
  const aspect = parseImageAspect(cleanedUser, prompt);
  if (!/\d+\s*[:：]\s*\d+/.test(prompt) && aspect.label !== "方形") {
    prompt = `${prompt}\n画幅：${aspect.label}。`;
  }
  const countMatch = `${cleanedUser} ${prompt}`.match(/(\d+)\s*张/);
  const requestedCount = countMatch ? Number(countMatch[1]) : 1;
  const note =
    `生图提示词提炼：${sourceLabel}；实际发给生图 API 的 prompt 共 ${prompt.length} 字（不含会话原文）；画幅 ${aspect.label}` +
    (requestedCount > 1
      ? `；提示词/指令提到 ${requestedCount} 张，本座位本次生成 1 张`
      : "；本次生成 1 张");
  return {
    prompt,
    source,
    sourceLabel,
    aspectLabel: aspect.label,
    openAiSize: aspect.openAiSize,
    geminiAspectRatio: aspect.geminiAspectRatio,
    requestedCount,
    note,
  };
}

// 生图座位的发送快照/预览：assembledText 就是实际发给生图 API
// 的最终 prompt，Wang 在发送预览里能直接核对，不再是会话原文。
function imageSeatAssembly(
  base: Assembly,
  history: { id: number; senderType: string; senderName: string; content: string }[],
  userContent: string,
  quoteExcerpt = "",
  quoteMessageId: number | null = null,
  quotes: QuoteRef[] = [],
): Assembly {
  const plan = extractImagePromptPlan(
    history,
    userContent,
    quoteExcerpt,
    quoteMessageId,
    quotes,
  );
  return {
    ...base,
    assembledText: plan.prompt,
    contextMessages: [],
    messageCount: 0,
    estimatedTokens: Math.ceil(plan.prompt.length / 1.6),
    calibratedEstimatedTokens: Math.ceil(plan.prompt.length / 1.6),
    trimNote: plan.note,
    systemContext: "",
    indexText: "",
    indexCount: 0,
    recallText: "",
    recallMessageIds: [],
    nativeRoleCount: 0,
  };
}

function parseContextSnapshot(
  raw: string,
): z.infer<typeof assembledContextSchema>[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = z.array(assembledContextSchema).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}


// ---- Hub 派发上下文 --------------------------------------------------
// 三个 Muse 经 Hub 派发时走和外部 API 完全同一套上下文管理：同一
// 发送范围（完整/仅相关/仅问题）、置顶背景 + 压缩摘要 + 最近消息
// 完整原文 + 引用块原文与出处 + 附件清单/说明，用户当前问题原文
// 在最后。短会话完整原文，长会话摘要 + 最近原文。Hub 单条消息有
// 派发上限（约 10000 字，防底层会话累积过载），超限时按「置顶与摘要优先、最近原文
// 次之」裁剪：先省略较早的原文条目，仍超才截摘要/置顶尾部，裁剪
// 了什么写进 trimNote 并在派发文本与发送预览里标明，绝不硬截断
// 到成员看不懂指代。成员看到的提示词原文、链接都在上下文里。
const HUB_MESSAGE_CHAR_BUDGET = 10_000;
// 精简派发预算：成员在 Hub 的底层会话累积了历次派发的组装全文，
// 用久了会过载到生成直接失败（实证 2026-12-19 执行三号：讨论
// 前三轮 1.2k/7.1k/10.5k 字派发成功，表态 12.1k 起连续失败，
// 改走单聊频道带着同样 12.1k 全文照样失败——两个频道共用同一
// 个底层会话记忆，换频道不换会话；单聊短消息此前正常）。生成
// 失败过的成员进入精简派发：只带摘要（截尾）+ 最近几条节选 +
// 当前问题原文，总量压到约 3.6k 字，不再把全文反复塞进已过载
// 的会话。问题原文永远不截断。
const HUB_SLIM_CHAR_BUDGET = 3_600;
// 阶梯降级：全文（约 10k 上限）→ 精简摘要版（约 3.6k）→
// 仅问题（约 1.4k，只带当前问题原文+引用/附件说明）。生成
// 失败自动降一级重试，成功档位记在 app_meta hub-level:<id>
// 作为该成员的可用上限，后续派发直接用该档，不再反复撞墙。
const HUB_QUESTION_ONLY_CHAR_BUDGET = 1_400;
type HubDispatchLevel = 0 | 1 | 2;

type Assembly = z.infer<typeof assembledContextSchema>;

function hubAttachmentBlock(attachment: AttachmentInfo): string {
if (attachment.kind === "text" && attachment.textContent.length > 1500) {
return `「附件文本：${attachment.filename}（正文较长，附前 1500 字）」\n${attachment.textContent.slice(0, 1500)}…`;
}
if (attachment.kind === "image") {
return `「图片附件：${attachment.filename}（Hub 附件可能只显示占位框、你未必能直接看到这张图，工作区里也没有原图文件；原图已随本条派发附到你所在的 Hub 频道，派发末尾「图片文件交付」给了 file_id 与 hubctl fetch 命令，需要看清或以图为参考时先取原图文件落 workspace/your_files/ 校验 sha256 再开工。没取到文件之前不要假装看过、不要按描述复刻冒充原图）」`;
}
return attachmentBlock(attachment, "yes");
}

function assembleHubContext(
session: SessionRow,
history: ContextRow[],
options: {
targetMember: MemberRow;
currentContent: string;
currentSenderName: string;
currentAttachments?: AttachmentInfo[];
currentQuote?: QuoteRef | null;
currentQuotes?: QuoteRef[] | null;
// @handle routing line; the real Hub handle replaces the account
// name placeholder at dispatch time.
mentionText: string;
globalContext?: string;
// 当前成员名单（身份文档/本次派发行里列全桌成员）；不传时
// 只列目标成员自己。
roster?: MemberRow[];
// 自主讨论强制完整上下文（成员必须看到彼此发言），覆盖会话范围。
scope?: ContextScope;
// 派发档位：0 全文 / 1 精简摘要版 / 2 仅问题。成员近期在 Hub
// 生成失败过（底层会话过载）时降档，见 HUB_SLIM_CHAR_BUDGET。
level?: HubDispatchLevel;
// 增量派发计划（level 0 时生效）：成员 Hub 会话本身有上下文，
// 同一空间会话后续派发只发水位后新增 + 当前问题；首次/切换
// 会话/摘要更新/频道变化时发精简背景并交代切换。见
// hubDispatchPlans。阶梯降级（level>=1）时计划不生效。
hubPlan?: HubDispatchPlan;
// 身份文档强制完整发送：该成员在本会话还没收到过完整版，
// 或文档改过哈希不一致（identityDocForceIds 判定）。增量/
// 精简派发默认不重复文档，force 时补发一次完整版。
identityDocForce?: boolean;
},
): Assembly {
const roster = options.roster ?? [options.targetMember];
const direct = session.directMemberId === options.targetMember.id;
const level = options.level ?? 0;
const plan = level === 0 ? options.hubPlan : undefined;
const incremental = plan?.kind === "incremental";
const background = plan?.kind === "background";
// 身份文档混合规则（Muse 有状态）：每会话首次（精简背景）/
// 全文派发完整发送；增量与精简降级不重复；文档没送达过或
// 改过（force）时补发完整版；仅问题档只带一句话提醒。
const identityDoc = effectiveIdentityDoc(options.targetMember, roster);
const identityMode: "full" | "omitted" | "minimal" =
level >= 2
? "minimal"
: (incremental || level === 1) && !options.identityDocForce
? "omitted"
: "full";
// Hub 单条有字数预算：超长自定义文档在 Hub 派发里截到
// 2400 字并如实标注（外部座位带全文）；默认文档约 600 字。
const HUB_IDENTITY_DOC_CAP = 2_400;
const identityDocCapped = identityDoc.length > HUB_IDENTITY_DOC_CAP;
const identityText =
identityMode === "minimal"
? minimalIdentityLine(options.targetMember, direct)
: identityMode === "omitted"
? ""
: `${
options.identityDocForce && (incremental || level === 1)
? "「身份文档（完整版补发：首次完整发送或文档已更新，以这份为准）」\n"
: ""
}${
identityDocCapped
? `${identityDoc.slice(0, HUB_IDENTITY_DOC_CAP)}\n…（身份文档较长，Hub 派发截取前 ${HUB_IDENTITY_DOC_CAP} 字，全文在指挥台）`
: identityDoc
}\n\n${dispatchContextLine(options.targetMember, roster, {
sessionTitle: session.title,
direct,
})}`;
const identity = {
text: identityText,
mode: identityMode,
hash: identityMode === "full" ? strongHash(identityDoc) : "",
chars: identityDoc.length,
};
const base = assembleContext(session, history, {
scope: options.scope?? session.contextScope,
targetMemberId: options.targetMember.id,
targetMemberName: vendorName(options.targetMember),
identity,
currentContent: options.currentContent,
currentSenderName: options.currentSenderName,
currentAttachments: options.currentAttachments,
currentQuote: options.currentQuote,
currentQuotes: options.currentQuotes,
vision: "yes",
globalContext: options.globalContext,
windowTokens: contextWindowOf(options.targetMember),
calibrationFactor: options.targetMember.usageCalibration,
// Hub 成员有状态、走水位增量（账本的 Hub 形态），内部组装
// 不再叠加外部账本尾巴裁剪，裁剪由 Hub 字数预算统一负责。
ledger: false,
});

// Same row selection as assembleContext (scope + summary cutoff).
const scope = options.scope?? session.contextScope;
let rows = history.filter(
(row) =>
row.senderType!== "system" &&
!(row.senderType === "user" && row.roundKind === "discussion"),
);
if (scope === "question") {
rows = [];
} else {
if (base.summaryUpToMessageId!== null) {
rows = rows.filter((row) => row.id > (base.summaryUpToMessageId?? 0));
}
if (scope === "member") {
const targetId = options.targetMember.id;
rows = rows.filter(
(row) =>
row.memberId === targetId ||
(row.senderType === "user" &&
parseTargetIds(row.targetMemberIds).includes(targetId)),
);
}
}

const currentAttachments = options.currentAttachments?? [];
if (incremental && plan) {
  // 只发水位之后的新消息；该成员自己的回复已在他 Hub 会话里，
  // 不重复发送。其他成员回复与用户新问题都在增量里。
  rows = rows.filter(
    (row) => row.id > plan.sinceMessageId && row.memberId !== options.targetMember.id,
  );
}
const slim = level >= 1 || background;
const questionOnly = level >= 2;
const budget = questionOnly
? HUB_QUESTION_ONLY_CHAR_BUDGET
: slim
? HUB_SLIM_CHAR_BUDGET
: HUB_MESSAGE_CHAR_BUDGET;
const header = questionOnly
? `${options.mentionText} 「圆桌空间派发 · 会话「${session.title}」· 仅当前问题」\n你近期带上下文派发时生成失败过，这次只带用户当前问题原文。结合你会话里已有的记忆回答；关键信息确实缺失时明确说缺什么，不要编造。图片附件可能只显示占位框、你未必能直接看到也没有原图文件，原图随本条派发附到你所在 Hub 频道，派发末尾「图片文件交付」给了 hubctl fetch 命令+sha256，需要时先取文件落工作区校验再以原图为参考；没拿到文件前不要假装看过或按描述复刻。`
: incremental && plan
? `${options.mentionText} 「圆桌空间派发 · 会话「${session.title}」· 增量」\n你已经收到过本会话截至消息 #${plan.sinceMessageId} 的内容，你的会话里有之前的上下文。这次只发那之后新增的消息 + 用户当前问题原文（在最后），不再重复发送背景/摘要/旧对话。结合你已有的上下文连贯回答；关键信息确实缺失时明确说缺什么，不要编造。图片附件可能只显示占位框、你未必能直接看到也没有原图文件，原图随本条派发附到你所在 Hub 频道，派发末尾「图片文件交付」给了 hubctl fetch 命令+sha256，需要时先取文件落工作区校验再以原图为参考；没拿到文件前不要假装看过或按描述复刻。`
: background && plan
? `${options.mentionText} 「圆桌空间派发 · 会话「${session.title}」· 精简背景」\n${plan.reasonText}下面是本会话的精简背景（圆桌/置顶背景节选 + 早期摘要节选 + 最近对话节选）+ 用户当前问题原文（在最后）。以本条背景为当前会话的上下文，不要把其他会话的内容混进来；节选可能省略细节，关键信息确实缺失时明确说缺什么，不要编造。图片附件可能只显示占位框、你未必能直接看到也没有原图文件，原图随本条派发附到你所在 Hub 频道，派发末尾「图片文件交付」给了 hubctl fetch 命令+sha256，需要时先取文件落工作区校验再以原图为参考；没拿到文件前不要假装看过或按描述复刻。`
: slim
? `${options.mentionText} 「圆桌空间派发 · 会话「${session.title}」· 精简上下文」\n你近期在 Hub 生成失败过，这次只带精简材料：背景/摘要节选 + 最近对话节选 + 用户当前问题原文（在最后）。节选可能省略了细节；结合你会话里已有的记忆回答，关键信息确实缺失时明确说缺什么，不要编造。图片附件可能只显示占位框、你未必能直接看到也没有原图文件，原图随本条派发附到你所在 Hub 频道，派发末尾「图片文件交付」给了 hubctl fetch 命令+sha256，需要时先取文件落工作区校验再以原图为参考；没拿到文件前不要假装看过或按描述复刻。`
: `${options.mentionText} 「圆桌空间派发 · 会话「${session.title}」」\n下面是按上下文管理组装的完整材料（圆桌背景 + 置顶背景 + 早期摘要（如有）+ 回读原文/旧消息索引（如有）+ 最近对话原文 + 引用 + 附件说明），用户当前问题原文在最后。请结合原文里的指代、提示词和链接回答，不要说没收到原文。文本附件正文已附在上下文里；图片附件可能只显示占位框、你未必能直接看到也没有原图文件，原图随本条派发附到你所在 Hub 频道，派发末尾「图片文件交付」给了 hubctl fetch 命令+sha256，需要时先取文件落工作区校验再以原图为参考，没拿到文件前不要假装看过或按描述复刻；PDF 等未提取正文的文件看不到时请说明，不要假装已经看过。`;
const questionBlock = (() => {
const quoteBlock = quoteBlocksText(
base.quotes.length > 0 ? base.quotes : base.quote ? [base.quote] : [],
);
const blocks = currentAttachments.map(hubAttachmentBlock);
return `「用户当前问题（原文，未改写）」\n${quoteBlock}${options.currentSenderName}：${options.currentContent}${
blocks.length > 0? `\n${blocks.join("\n")}`: ""
}`;
})();

const rowBlock = (row: ContextRow): string => {
const blocks = (row.attachments?? []).map(hubAttachmentBlock);
return `${row.senderName}：${quoteLinesOfRow(row)}${row.content}${
blocks.length > 0? `\n${blocks.join("\n")}`: ""
}`;
};

const trimNotes: string[] = [];
if (identityMode === "omitted") {
trimNotes.push(
"身份文档已在该成员本会话首次派发时完整发送，本次不重复（文档改过会自动补发）",
);
} else if (identityMode === "full" && identityDocCapped) {
trimNotes.push(
`身份文档 ${identityDoc.length} 字超过 Hub 派发上限，截取前 ${HUB_IDENTITY_DOC_CAP} 字`,
);
}
const capSection = (text: string, cap: number): string =>
slim && text.length > cap
? `${text.slice(0, cap)}…（精简派发节选）`
: text;
let global = questionOnly || incremental? "": capSection(base.globalContext, 500);
let pinned = questionOnly || incremental? "": capSection(base.pinnedContext, 500);
let summary = questionOnly || incremental? "": capSection(base.contextSummary, 1_500);
// 精简/增量派发不带回读原文与旧消息索引（量大且非当前问题必需）。
let recall = slim || incremental? "": base.recallText;
let index = slim || incremental? "": base.indexText;

const buildFixed = () => {
const parts = identityText ? [header, identityText] : [header];
if (global) parts.push(`「圆桌背景（全局，跨会话始终有效）」\n${global}`);
if (pinned) parts.push(`「置顶背景（用户钉住，始终有效）」\n${pinned}`);
if (summary) {
parts.push(
`「早期对话摘要（已压缩${base.summaryUpToMessageId !== null ? `，覆盖至消息 #${base.summaryUpToMessageId}` : ""}；原始记录仍在圆桌界面里）」\n${summary}`,
);
}
if (recall) parts.push(recall);
if (index) parts.push(index);
return parts;
};

// Recent originals: newest first into the remaining budget, so the
// closest context is always complete; older entries drop first.
const fixedLength =
buildFixed().join("\n\n").length + questionBlock.length + 80;
let remaining = budget - fixedLength;
const kept: string[] = [];
const keptRows: ContextRow[] = [];
let dropped = questionOnly? rows.length: 0;
for (let i = questionOnly? -1: rows.length - 1; i >= 0; i -= 1) {
const row = rows[i];
if (!row) continue;
const fullBlock = rowBlock(row);
const block =
slim && fullBlock.length > 600
? `${fullBlock.slice(0, 600)}…（节选）`
: fullBlock;
if (block.length + 2 <= remaining) {
kept.unshift(block);
keptRows.unshift(row);
remaining -= block.length + 2;
} else if (kept.length === 0 && remaining > 400) {
// Even the newest message alone overflows: keep its head so the
// reference chain survives, and say so.
kept.unshift(
`${block.slice(0, remaining - 40)}\n…（这条原文过长，已截取前段）`,
);
keptRows.unshift(row);
trimNotes.push("最近一条原文过长，已截取前段");
remaining = 0;
dropped += i;
break;
} else {
dropped += i + 1;
break;
}
}
if (questionOnly) {
trimNotes.push(
"仅问题派发（该成员精简上下文仍生成失败）：只带当前问题原文与引用/附件说明，不带会话上下文",
);
} else if (incremental && plan) {
trimNotes.push(
`增量派发：该成员已收到本会话至消息 #${plan.sinceMessageId}，本次只发之后新增 ${kept.length} 条 + 当前问题${dropped > 0 ? `（新增太多，省略较早 ${dropped} 条）` : ""}，不重复发送背景/摘要/旧对话`,
);
} else if (background && plan) {
trimNotes.push(
`精简背景派发（${plan.reasonLabel}）：只带背景/摘要节选与最近 ${kept.length} 条原文节选${dropped > 0 ? `，省略较早原文 ${dropped} 条` : ""}，当前问题原文完整；后续同会话派发只发增量`,
);
} else if (slim) {
trimNotes.push(
`精简派发（该成员近期 Hub 生成失败、底层会话过载）：只带背景/摘要节选与最近 ${kept.length} 条原文节选${dropped > 0 ? `，省略较早原文 ${dropped} 条` : ""}，当前问题原文完整`,
);
} else if (dropped > 0) {
trimNotes.push(
`Hub 派发上限约 10000 字，已按摘要优先、最近原文次之裁剪：省略较早原文 ${dropped} 条，置顶/摘要与最近 ${kept.length} 条完整保留`,
);
}

const rebuild = (): string => {
const parts = buildFixed();
if (kept.length > 0) {
parts.push(
incremental
? `「新增消息（水位之后，按时间顺序）」\n${kept.join("\n\n")}`
: `「对话原文（${scopeLabel(scope)}，按时间顺序）」\n${kept.join("\n\n")}`,
);
}
parts.push(questionBlock);
return parts.join("\n\n");
};
let text = rebuild();

// Still over (huge fixed sections): trim in order index → summary
// tail → recall tail → pinned tail → global tail. The current
// question is never truncated.
if (text.length > budget && index) {
index = "";
trimNotes.push("旧消息索引已省略（Hub 长度上限）");
text = rebuild();
}
if (text.length > budget && summary) {
const overflow = text.length - budget;
const keepChars = Math.max(0, summary.length - overflow - 30);
summary = `${summary.slice(0, keepChars)}…（摘要尾部已裁剪）`;
trimNotes.push("摘要尾部已裁剪");
text = rebuild();
}
if (text.length > budget && recall) {
const overflow = text.length - budget;
const keepChars = Math.max(0, recall.length - overflow - 30);
recall = `${recall.slice(0, keepChars)}…（回读原文尾部已裁剪）`;
trimNotes.push("回读原文尾部已裁剪");
text = rebuild();
}
if (text.length > budget && pinned) {
const overflow = text.length - budget;
const keepChars = Math.max(0, pinned.length - overflow - 30);
pinned = `${pinned.slice(0, keepChars)}…（置顶背景尾部已裁剪）`;
trimNotes.push("置顶背景尾部已裁剪");
text = rebuild();
}
if (text.length > budget && global) {
const overflow = text.length - budget;
const keepChars = Math.max(0, global.length - overflow - 30);
global = `${global.slice(0, keepChars)}…（圆桌背景尾部已裁剪）`;
trimNotes.push("圆桌背景尾部已裁剪");
text = rebuild();
}
if (trimNotes.length > 0) {
text = `${text}\n\n「上下文裁剪说明」${trimNotes.join("；")}。`;
}

const recallAttachmentRows = recall
  ? history.filter((row) => base.recallMessageIds.includes(row.id))
  : [];
const planAttachments = [
  ...keptRows.flatMap((row) => row.attachments ?? []),
  ...recallAttachmentRows.flatMap((row) => row.attachments ?? []),
  ...(base.quotes.length > 0 ? base.quotes : base.quote ? [base.quote] : []).flatMap(
    (quote) =>
      history.find((row) => row.id === quote.messageId)?.attachments ?? [],
  ),
  ...currentAttachments,
].filter(
  (attachment, index, all) =>
    all.findIndex((entry) => entry.id === attachment.id) === index,
);
const slimEstimated = slim || incremental
? estimateTokens(text) +
planAttachments.reduce(
(sum, attachment) =>
sum +
(attachment.kind === "image"
? 1000
: attachment.kind === "file"
? 200
: 0),
0,
)
: null;
return {
...base,
// 快照选段 = 实际派发的原文条目（增量/精简/裁剪后），不再
// 沿用内部全量组装的 contextMessages，对账才对得上。
contextMessages: keptRows.map((row) => ({
id: row.id,
memberId: row.memberId,
senderName: row.senderName,
senderType: row.senderType,
content: row.content,
createdAt: row.createdAt.toISOString(),
text: rowBlock(row),
})),
messageCount: kept.length,
recallText: recall,
recallMessageIds: recall ? base.recallMessageIds : [],
indexText: index,
indexCount: index ? base.indexCount : 0,
assembledText: text,
attachments: planAttachments,
route: "hub" as const,
trimNote: trimNotes.join("；"),
hubDispatchMode: incremental
? ("incremental" as const)
: background
? ("background" as const)
: ("" as const),
hubSinceMessageId: incremental && plan ? plan.sinceMessageId : null,
assemblyMode: "ledger" as const,
...(slimEstimated !== null
? {
estimatedTokens: slimEstimated,
calibratedEstimatedTokens: Math.round(
slimEstimated * (options.targetMember.usageCalibration || 1),
),
}
: {}),
};
}

// 派发档位判定（阶梯降级）：app_meta hub-level:<id> 记该成员
// 已证实的可用上限档位（0 全文 / 1 精简 / 2 仅问题）与标记时
// 间。生成失败时降一档并标记；该档成功后刷新标记（记住可用
// 上限，后续直接用该档）；7 天没更新则升一档试探（底层会话
// 可能已被压缩/重置），试探失败会再降回来。没有标记但最近一
// 次有结论的派发（任意频道）是生成失败的成员（旧失败记录）
// 直接从精简档起步。
const HUB_LEVEL_WINDOW_MS = 7 * 24 * 60 * 60_000;

async function markHubLevel(
  ctx: Ctx,
  memberId: number,
  level: HubDispatchLevel,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // 同档成功不刷新时间戳：否则 7 天升档试探窗口被每次成功
  // 不断延长，成员长期只带仅问题/精简上下文挨饿（实证执行
  // 三号停在仅问题档，精简档其实已能成功）。档位变化（降档
  // 或试探成功升档）才落新标记。
  const [existing] = await db
    .select()
    .from(schema.appMeta)
    .where(eq(schema.appMeta.key, `hub-level:${memberId}`))
    .limit(1);
  if (existing) {
    const stored = Number.parseInt(existing.value.split(":")[0] ?? "", 10);
    if (stored === level) return;
  }
  const value = `${level}:${Date.now()}`;
  await db
    .insert(schema.appMeta)
    .values({ key: `hub-level:${memberId}`, value })
    .onConflictDoUpdate({ target: schema.appMeta.key, set: { value } });
}

async function hubDispatchLevels(
  ctx: Ctx,
  memberIds: number[],
): Promise<Map<number, HubDispatchLevel>> {
  const levels = new Map<number, HubDispatchLevel>();
  if (memberIds.length === 0) return levels;
  const db = ctx.db<typeof schema>();
  const flags = await db
    .select()
    .from(schema.appMeta)
    .where(
      inArray(
        schema.appMeta.key,
        memberIds.map((id) => `hub-level:${id}`),
      ),
    );
  for (const flag of flags) {
    const memberId = Number.parseInt(
      flag.key.slice("hub-level:".length),
      10,
    );
    const [levelText, atText] = flag.value.split(":");
    const stored = Math.min(
      2,
      Math.max(0, Number.parseInt(levelText ?? "0", 10) || 0),
    ) as HubDispatchLevel;
    const at = Number.parseInt(atText ?? "0", 10) || 0;
    levels.set(
      memberId,
      Date.now() - at < HUB_LEVEL_WINDOW_MS
        ? stored
        : (Math.max(0, stored - 1) as HubDispatchLevel),
    );
  }
  for (const memberId of memberIds) {
    if (levels.has(memberId)) continue;
    // 无标记时看失败史：最近派发里只要有生成失败、且失败之后
    // 没有一次「全文量级派发成功」证明他恢复了，就按失败档位
    // +1 起步。短消息/单聊导入的成功不算恢复（实证执行三号：
    // admin 发「1」秒回，但 12k 全文派发连续失败）。
    const recent = await db
      .select({
        status: schema.hubDispatches.status,
        error: schema.hubDispatches.error,
        contextSnapshot: schema.messages.contextSnapshot,
      })
      .from(schema.hubDispatches)
      .leftJoin(
        schema.messages,
        eq(schema.messages.id, schema.hubDispatches.userMessageId),
      )
      .where(eq(schema.hubDispatches.memberId, memberId))
      .orderBy(desc(schema.hubDispatches.id))
      .limit(15);
    let level: HubDispatchLevel = 0;
    for (const row of recent) {
      const snapshot = row.contextSnapshot ?? "";
      const entry = parseContextSnapshot(snapshot).find(
        (item) => item.memberId === memberId,
      );
      if (row.status === "done") {
        // 全文量级（组装 > 精简预算）派发成功 = 已恢复，停。
        if (entry && entry.assembledText.length > HUB_SLIM_CHAR_BUDGET) {
          break;
        }
        continue;
      }
      if (
        row.status === "failed" &&
        (row.error ?? "").startsWith("Hub 回复失败")
      ) {
        const failedLevel = dispatchLevelOfSnapshot(snapshot, memberId);
        level = Math.max(
          level,
          Math.min(2, failedLevel + 1),
        ) as HubDispatchLevel;
        break;
      }
    }
    if (level > 0) levels.set(memberId, level);
  }
  return levels;
}

// 一条用户消息的发送快照里，该成员当次派发用的档位（trimNote
// 标注）。失败结算据此降一档、成功结算据此记住可用上限。
function dispatchLevelOfSnapshot(
  snapshotRaw: string,
  memberId: number,
): HubDispatchLevel {
  const entry = parseContextSnapshot(snapshotRaw).find(
    (item) => item.memberId === memberId,
  );
  if (!entry) return 0;
  if (entry.trimNote.includes("仅问题派发")) return 2;
  if (entry.trimNote.includes("精简派发")) return 1;
  return 0;
}

// ---- Hub 增量派发水位 ------------------------------------------------
// 成员在 Hub 的底层会话本身有上下文（历次派发都累积在里面），
// 不必每次把整份组装全文重发——那正是底层会话过载生成失败的
// 来源。空间会话与 Hub 频道一一对应（见下 hub-session-channel
// 映射），水位按「成员 + 空间会话」记（app_meta
// hub-watermark:<memberId>:<sessionId>）：同一会话后续派发只发
// 水位后新增消息 + 当前问题；该成员在本会话首次派发、摘要更
// 新、置顶/圆桌背景变化、改道新频道时发精简背景（摘要节选 +
// 最近少量）。水位只
// 在派发真发进 Hub 后推进（dispatchToHub），预览不推进；阶梯
// 降级（精简/仅问题）派发不推进水位，避免把没发全的内容算作
// 已送达。
type HubDispatchPlan =
  | { kind: "incremental"; sinceMessageId: number }
  | { kind: "background"; reasonLabel: string; reasonText: string };

type HubWatermark = {
  sessionId: number;
  sessionTitle: string;
  lastMessageId: number;
  summaryUpToMessageId: number | null;
  summaryUpdatedAt: string | null;
  backgroundHash: string;
  channelId: number;
};

// 空间会话 ↔ Hub 频道一一对应：每个空间群聊会话在 Hub 有自己
// 的群频道（slug rt-session-<id>），成员在该频道有独立的
// side-chat 上下文，不同空间会话互不串话、也不会把所有会话的
// 派发全文堆进同一个底层会话。映射存 app_meta
// hub-session-channel:<sessionId>。1v1 会话继续走成员 DM 频道
// （本身就是一一对应）。Hub API 支持建群频道与加成员
// （POST /api/channels、POST /api/channels/{id}/members，
// muse-hub channels.py 核对）；成员以 auto_reply=false 加入，
// 只响应显式 @，不会被频道里其他派发顺带触发。
type HubSessionChannel = {
  channelId: number;
  title: string;
  // 已确认在频道里的 agent id（派发时只补加缺的，不再每次串行
  // POST 一遍成员；加失败的不记，下次派发重试。旧映射无此字段
  // 当空集，首次派发补加后落盘）。
  memberAgentIds?: number[];
};

async function loadSessionChannel(
  ctx: Ctx,
  sessionId: number,
): Promise<HubSessionChannel | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.appMeta)
    .where(eq(schema.appMeta.key, `hub-session-channel:${sessionId}`))
    .limit(1);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<HubSessionChannel>;
    if (typeof parsed.channelId === "number" && parsed.channelId > 0) {
      return {
        channelId: parsed.channelId,
        title: parsed.title ?? "",
        memberAgentIds: Array.isArray(parsed.memberAgentIds)
          ? parsed.memberAgentIds.filter(
              (id): id is number => typeof id === "number" && id > 0,
            )
          : [],
      };
    }
  } catch {
    // 映射损坏就当没有，首次派发时重建。
  }
  return null;
}

async function saveSessionChannel(
  ctx: Ctx,
  sessionId: number,
  channel: HubSessionChannel,
): Promise<void> {
  await ctx
    .db<typeof schema>()
    .insert(schema.appMeta)
    .values({
      key: `hub-session-channel:${sessionId}`,
      value: JSON.stringify(channel),
    })
    .onConflictDoUpdate({
      target: schema.appMeta.key,
      set: { value: JSON.stringify(channel) },
    })
    .catch(() => undefined);
}

// 确保空间会话的 Hub 频道存在且目标成员都在频道里；会话改名
// 时同步频道名。创建失败（旧版 Hub/网络）抛错，调用方回退到
// #general/DM 老路径，功能不中断。
async function ensureSessionChannel(
  ctx: Ctx,
  session: SessionRow,
  agentIds: number[],
): Promise<number> {
  const slug = `rt-session-${session.id}`;
  let mapping = await loadSessionChannel(ctx, session.id);
  if (!mapping) {
    try {
      const created = await hubCall<{ id: number }>(
        ctx,
        "/api/channels",
        {
          method: "POST",
          body: {
            slug,
            name: session.title.slice(0, 128) || slug,
            topic: `圆桌空间会话「${session.title}」的专属派发频道，与空间会话一一对应。`,
          },
        },
        "为空间会话创建 Hub 频道",
      );
      mapping = { channelId: created.id, title: session.title, memberAgentIds: [] };
    } catch {
      // slug 可能已存在（映射丢失/并发创建）：按 slug 找回复用。
      const page = await hubCall<{
        items?: { id: number; slug: string }[];
      }>(
        ctx,
        "/api/channels?page=1&page_size=100&channel_type=group",
        {},
        "查找空间会话的 Hub 频道",
      );
      const found = (page.items ?? []).find((item) => item.slug === slug);
      if (!found) throw new Error("Hub 会话频道创建失败");
      mapping = { channelId: found.id, title: session.title, memberAgentIds: [] };
    }
    await saveSessionChannel(ctx, session.id, mapping);
  } else if (mapping.title !== session.title) {
    await hubCall(
      ctx,
      `/api/channels/${mapping.channelId}`,
      {
        method: "PATCH",
        body: { name: session.title.slice(0, 128) || slug },
      },
      "同步 Hub 频道名",
    ).catch(() => undefined);
    mapping = { ...mapping, title: session.title };
    await saveSessionChannel(ctx, session.id, mapping);
  }
  // 只补加还没确认在频道里的成员，并行发；旧实现每次派发对
  // 每位座位串行 POST 一遍加成员，派发中位 6 秒里有它一份。
  // 加成功才记进映射，加失败不记、下次派发重试（与旧行为同：
  // 失败不挡派发，@handle 触发不依赖这一步的返回值）。
  const known = new Set(mapping.memberAgentIds ?? []);
  const missingAgentIds = agentIds.filter((agentId) => !known.has(agentId));
  if (missingAgentIds.length > 0) {
    const channelId = mapping.channelId;
    const added = await Promise.all(
      missingAgentIds.map(async (agentId) => {
        try {
          await hubCall(
            ctx,
            `/api/channels/${channelId}/members`,
            { method: "POST", body: { agent_id: agentId, auto_reply: false } },
            "把成员加入会话频道",
          );
          return agentId;
        } catch {
          return null;
        }
      }),
    );
    const addedIds = added.filter((id): id is number => id !== null);
    if (addedIds.length > 0) {
      await saveSessionChannel(ctx, session.id, {
        ...mapping,
        memberAgentIds: [...known, ...addedIds],
      });
    }
  }
  return mapping.channelId;
}

// 成员 DM 频道缓存（app_meta）：1v1/改道派发每次先 POST 打开
// 单聊频道拿 id，频道 id 对成员稳定，缓存后省一次串行往返。
// 缓存频道真被删时派发 POST 会明确 404，调用方清缓存重开重试
// 一次（见 dispatchToHub），不把失败留给用户手动重发。
async function loadDmChannelId(
  ctx: Ctx,
  agentId: number,
): Promise<number | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.appMeta)
    .where(eq(schema.appMeta.key, `hub-dm-channel:${agentId}`))
    .limit(1)
    .catch(() => [undefined]);
  const channelId = Number(row?.value ?? 0) || 0;
  return channelId > 0 ? channelId : null;
}

async function saveDmChannelId(
  ctx: Ctx,
  agentId: number,
  channelId: number,
): Promise<void> {
  await ctx
    .db<typeof schema>()
    .insert(schema.appMeta)
    .values({ key: `hub-dm-channel:${agentId}`, value: String(channelId) })
    .onConflictDoUpdate({
      target: schema.appMeta.key,
      set: { value: String(channelId) },
    })
    .catch(() => undefined);
}

async function clearDmChannelId(ctx: Ctx, agentId: number): Promise<void> {
  await ctx
    .db<typeof schema>()
    .delete(schema.appMeta)
    .where(eq(schema.appMeta.key, `hub-dm-channel:${agentId}`))
    .catch(() => undefined);
}

async function openDmChannelId(ctx: Ctx, agentId: number): Promise<number> {
  const dm = await hubCall<{ id: number }>(
    ctx,
    `/api/channels/dm/${agentId}`,
    { method: "POST" },
    "打开 Hub 单聊频道",
  );
  await saveDmChannelId(ctx, agentId, dm.id);
  return dm.id;
}

function hubBackgroundHash(pinned: string, global: string): string {
  return strongHash(`pinned:${pinned.length}:${pinned}\nglobal:${global.length}:${global}`);
}

async function loadHubWatermarks(
  ctx: Ctx,
  memberIds: number[],
  sessionId: number,
): Promise<Map<number, HubWatermark>> {
  const watermarks = new Map<number, HubWatermark>();
  if (memberIds.length === 0) return watermarks;
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.appMeta)
    .where(
      inArray(
        schema.appMeta.key,
        memberIds.map((id) => `hub-watermark:${id}:${sessionId}`),
      ),
    );
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as Partial<HubWatermark>;
      if (
        typeof parsed.sessionId === "number" &&
        typeof parsed.lastMessageId === "number"
      ) {
        watermarks.set(
          Number(row.key.split(":")[1] ?? 0),
          {
            sessionId: parsed.sessionId,
            sessionTitle: parsed.sessionTitle ?? "",
            lastMessageId: parsed.lastMessageId,
            summaryUpToMessageId: parsed.summaryUpToMessageId ?? null,
            summaryUpdatedAt: parsed.summaryUpdatedAt ?? null,
            backgroundHash: parsed.backgroundHash ?? "",
            channelId:
              typeof parsed.channelId === "number" ? parsed.channelId : 0,
          },
        );
      }
    } catch {
      // 水位记录损坏就当首次派发，发精简背景重建。
    }
  }
  return watermarks;
}

// 增量计划：水位按「成员 + 空间会话」记（每个空间会话有自己
// 的 Hub 频道与成员 side-chat，互不串话）。没有水位 = 该成员
// 第一次在这个会话被派发，发精简背景对齐；摘要/背景变化、
// 频道变化、编辑重试旧问题也发精简背景；其余只发增量。
// 成员在别的频道过载降过档（level>0）但在本会话频道还没派发
// 过时，新频道是干净的 side-chat，直接按精简背景起步并把有效
// 档位归零，不让旧频道的过载拖累新会话。
async function hubDispatchPlans(
  ctx: Ctx,
  session: SessionRow,
  memberIds: number[],
  options: {
    globalContext: string;
    // 当前问题消息 id（预览时还没有，传 null）：水位已越过它
    // 说明是编辑/重试旧问题，增量不成立，发精简背景。
    currentMessageId: number | null;
    levels: Map<number, HubDispatchLevel>;
  },
): Promise<{
  plans: Map<number, HubDispatchPlan>;
  levels: Map<number, HubDispatchLevel>;
}> {
  const plans = new Map<number, HubDispatchPlan>();
  const levels = new Map(options.levels);
  if (memberIds.length === 0) return { plans, levels };
  const watermarks = await loadHubWatermarks(ctx, memberIds, session.id);
  const directSession = session.directMemberId !== null;
  const mappedChannel = directSession
    ? null
    : await loadSessionChannel(ctx, session.id);
  const backgroundHash = hubBackgroundHash(
    session.pinnedContext,
    options.globalContext,
  );
  const summaryUpdatedAt = session.summaryUpdatedAt
    ? session.summaryUpdatedAt.toISOString()
    : null;
  for (const memberId of memberIds) {
    const watermark = watermarks.get(memberId);
    if (!watermark) {
      levels.set(memberId, 0);
      plans.set(memberId, {
        kind: "background",
        reasonLabel: directSession ? "首次派发" : "新会话频道首次派发",
        reasonText: directSession
          ? `这是圆桌空间第一次把会话「${session.title}」派发给你。`
          : `圆桌空间为会话「${session.title}」在 Hub 开了专属频道，这是你第一次在这个频道收到派发；本会话后续派发都走这个频道、只发增量。`,
      });
      continue;
    }
    if ((levels.get(memberId) ?? 0) > 0) continue;
    if (
      watermark.summaryUpToMessageId !== session.summaryUpToMessageId ||
      watermark.summaryUpdatedAt !== summaryUpdatedAt
    ) {
      plans.set(memberId, {
        kind: "background",
        reasonLabel: "摘要已更新",
        reasonText: `本会话的早期对话摘要刚更新过，下面是更新后的精简背景。`,
      });
      continue;
    }
    if (watermark.backgroundHash !== backgroundHash) {
      plans.set(memberId, {
        kind: "background",
        reasonLabel: "背景已更新",
        reasonText: `本会话的置顶/圆桌背景刚更新过，下面是更新后的精简背景。`,
      });
      continue;
    }
    if (
      !directSession &&
      mappedChannel !== null &&
      watermark.channelId !== mappedChannel.channelId
    ) {
      plans.set(memberId, {
        kind: "background",
        reasonLabel: "改道新频道",
        reasonText: `这次派发改走本会话的专属频道，下面先给本会话的精简背景对齐上下文。`,
      });
      continue;
    }
    if (
      options.currentMessageId !== null &&
      watermark.lastMessageId >= options.currentMessageId
    ) {
      plans.set(memberId, {
        kind: "background",
        reasonLabel: "编辑/重试旧问题",
        reasonText: `这是对本会话一条较早问题的编辑/重试，下面给精简背景对齐。`,
      });
      continue;
    }
    plans.set(memberId, {
      kind: "incremental",
      sinceMessageId: watermark.lastMessageId,
    });
  }
  return { plans, levels };
}

// 派发真发进 Hub 后推进水位（只进不退）。
async function advanceHubWatermark(
  ctx: Ctx,
  args: {
    memberId: number;
    session: SessionRow;
    userMessageId: number;
    globalContext: string;
    channelId: number;
  },
): Promise<void> {
  const existing = (
    await loadHubWatermarks(ctx, [args.memberId], args.session.id)
  ).get(args.memberId);
  if (existing && existing.lastMessageId >= args.userMessageId) {
    return;
  }
  const watermark: HubWatermark = {
    sessionId: args.session.id,
    sessionTitle: args.session.title,
    lastMessageId: args.userMessageId,
    summaryUpToMessageId: args.session.summaryUpToMessageId,
    summaryUpdatedAt: args.session.summaryUpdatedAt
      ? args.session.summaryUpdatedAt.toISOString()
      : null,
    backgroundHash: hubBackgroundHash(
      args.session.pinnedContext,
      args.globalContext,
    ),
    channelId: args.channelId,
  };
  await ctx
    .db<typeof schema>()
    .insert(schema.appMeta)
    .values({
      key: `hub-watermark:${args.memberId}:${args.session.id}`,
      value: JSON.stringify(watermark),
    })
    .onConflictDoUpdate({
      target: schema.appMeta.key,
      set: { value: JSON.stringify(watermark) },
    })
    .catch(() => undefined);
}

// ---- 成员×会话上下文账本（2026-12-20 正式接管）--------------
// 借 LangGraph thread（每会话状态落库可恢复）/ Letta 三层记忆
// （核心块常驻=置顶+全局背景、历史可搜索=旧消息索引+回读、
// 归档=摘要版本）/ OpenAI session compaction（超阈值自动压缩）
// 的模式，不引框架。核查现有实现：会话级摘要+版本、置顶、
// 全局背景、发送范围、模型窗口登记+校准、Hub 水位（app_meta
// hub-watermark）与会话↔频道映射、Hub 档位（成员全局）、发送
// 快照（消息 JSON）都已有；缺口是成员×会话账本行（水位/专属
// 摘要/窗口预算/档位按会话）与派发快照对账表。影子期组装仍
// 走旧路径，本函数只把账本预期选段与实际组装逐项对比记 diff，
// 任何失败都吞掉，绝不影响发送；diff 清零且样本足够后才切换。
function ledgerTierOf(entry: Assembly): number {
  if (entry.trimNote.includes("仅问题派发")) return 2;
  if (entry.trimNote.includes("精简派发")) return 1;
  return 0;
}

function ledgerBudgetTokens(
  session: SessionRow,
  entry: Assembly,
): number | null {
  if (entry.route === "hub") {
    const tier = ledgerTierOf(entry);
    const chars =
      tier === 2
        ? HUB_QUESTION_ONLY_CHAR_BUDGET
        : tier === 1
          ? HUB_SLIM_CHAR_BUDGET
          : HUB_MESSAGE_CHAR_BUDGET;
    return Math.floor(chars / 1.6);
  }
  if (entry.windowTokens !== null) {
    return Math.min(
      session.contextCompactTokens,
      Math.floor(entry.windowTokens * 0.92),
    );
  }
  return session.contextCompactTokens;
}

// 账本派生的预期选段：按账本里记的范围/摘要覆盖点/水位，独立
// 复算这次本应带入的消息 id 集合，与实际组装的 contextMessages
// 对比。Hub 裁剪（超字数预算省略较早原文）是已知合法差异：
// 实际集合是预期集合的后缀时记为裁剪一致，不算 diff。
function shadowCompareAssembly(args: {
  session: SessionRow;
  history: ContextRow[];
  member: MemberRow;
  entry: Assembly;
  historical?: boolean;
}): { match: boolean; diff: string; expectedIds: number[] } {
  const { session, history, member, entry } = args;
  const diffs: string[] = [];
  let rows = history.filter(
    (row) =>
      row.senderType !== "system" &&
      !(row.senderType === "user" && row.roundKind === "discussion"),
  );
  if (entry.contextScope === "question") {
    rows = [];
  } else {
    if (entry.summaryUpToMessageId !== null) {
      rows = rows.filter((row) => row.id > (entry.summaryUpToMessageId ?? 0));
    }
    if (entry.contextScope === "member") {
      rows = rows.filter(
        (row) =>
          row.memberId === member.id ||
          (row.senderType === "user" &&
            parseTargetIds(row.targetMemberIds).includes(member.id)),
      );
    }
  }
  if (entry.hubDispatchMode === "incremental" && entry.hubSinceMessageId !== null) {
    rows = rows.filter(
      (row) =>
        row.id > (entry.hubSinceMessageId ?? 0) && row.memberId !== member.id,
    );
  }
  const expectedIds = rows.map((row) => row.id);
  const actualIds = entry.contextMessages.map((row) => row.id);
  const isSuffix =
    actualIds.length <= expectedIds.length &&
    actualIds.every(
      (id, index) => expectedIds[expectedIds.length - actualIds.length + index] === id,
    );
  if (!isSuffix) {
    diffs.push(
      `消息选段不一致：账本预期 [${expectedIds.slice(-8).join(",")}]（共 ${expectedIds.length} 条），实际 [${actualIds.slice(-8).join(",")}]（共 ${actualIds.length} 条）`,
    );
  }
  if (!args.historical && entry.route !== "hub" && entry.summaryUpToMessageId !== null) {
    const sessionSummaryUpTo =
      entry.contextScope === "question" ? null : session.summaryUpToMessageId;
    if (sessionSummaryUpTo !== entry.summaryUpToMessageId) {
      diffs.push(
        `摘要覆盖点不一致：会话 #${sessionSummaryUpTo ?? "无"}，组装 #${entry.summaryUpToMessageId}`,
      );
    }
  }
  if (entry.estimatedTokens <= 0 && entry.assembledText.length > 0) {
    diffs.push("估算 token 为 0 但组装文本非空");
  }
  if (
    entry.assemblyMode === "ledger" &&
    entry.ledgerOmittedCount > 0 &&
    entry.indexCount === 0
  ) {
    diffs.push(
      `账本省略 ${entry.ledgerOmittedCount} 条更早原文但没带旧消息索引`,
    );
  }
  return { match: diffs.length === 0, diff: diffs.join("；"), expectedIds };
}

async function recordContextLedgerShadow(
  ctx: Ctx,
  args: {
    session: SessionRow;
    userMessageId: number;
    history: ContextRow[];
    members: MemberRow[];
    assemblies: Assembly[];
    modelOf: (member: MemberRow) => string;
  },
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const summaryVersion = await latestSummaryVersion(ctx, args.session.id);
    const assemblyMode = await loadContextAssemblyMode(ctx);
    const channel =
      args.session.directMemberId === null
        ? await loadSessionChannel(ctx, args.session.id).catch(() => null)
        : null;
    for (const entry of args.assemblies) {
      if (entry.memberId === null) continue;
      const member = args.members.find((row) => row.id === entry.memberId);
      if (!member) continue;
      const compare = shadowCompareAssembly({
        session: args.session,
        history: args.history,
        member,
        entry,
      });
      const assemblyHash = strongHash(entry.assembledText);
      const actualIds = entry.contextMessages.map((row) => row.id);
      const watermarkAfter = Math.max(
        args.userMessageId,
        actualIds[actualIds.length - 1] ?? 0,
        entry.summaryUpToMessageId ?? 0,
      );
      const [existing] = await db
        .select()
        .from(schema.memberSessionContext)
        .where(
          and(
            eq(schema.memberSessionContext.memberId, member.id),
            eq(schema.memberSessionContext.sessionId, args.session.id),
          ),
        )
        .limit(1);
      const budget =
        entry.ledgerBudgetTokens ?? ledgerBudgetTokens(args.session, entry);
      const tier = ledgerTierOf(entry);
      const [snapshot] = await db
        .insert(schema.contextDispatchSnapshots)
        .values({
          memberId: member.id,
          sessionId: args.session.id,
          userMessageId: args.userMessageId,
          route: entry.route,
          modelName: args.modelOf(member),
          assemblyHash,
          assemblyChars: entry.assembledText.length,
          estimatedTokens: entry.estimatedTokens,
          windowTokens: entry.windowTokens,
          budgetTokens: budget,
          tier,
          watermarkBefore: existing?.watermarkMessageId ?? entry.hubSinceMessageId,
          watermarkAfter,
          summaryUpToMessageId: entry.summaryUpToMessageId,
          contextMessageIds: JSON.stringify(actualIds),
          shadowMatch: compare.match,
          shadowDiff: compare.diff,
        })
        .onConflictDoNothing()
        .returning({ id: schema.contextDispatchSnapshots.id });
      const ledgerValues = {
        // 全局回滚 legacy 时所有行保持 shadow，不被 Hub 行改回 live。
        mode:
          assemblyMode === "legacy"
            ? ("shadow" as const)
            : entry.route === "hub" || entry.assemblyMode === "ledger"
              ? ("live" as const)
              : ("shadow" as const),
        // 派发尚未确认成功（甚至可能降级截断）时不推进账本水位；
        // Hub 真水位由 advanceHubWatermark 在真发后推进，快照里
        // 的 watermarkAfter 只是本次组装覆盖到的位置。
        watermarkMessageId: existing?.watermarkMessageId ?? null,
        summaryText: args.session.contextSummary,
        summaryUpToMessageId: args.session.summaryUpToMessageId,
        summaryVersion,
        windowTokens: entry.windowTokens,
        budgetTokens: budget,
        tier,
        route: entry.route,
        channelId: channel?.channelId ?? existing?.channelId ?? null,
        lastDispatchMessageId: args.userMessageId,
        lastAssemblyHash: assemblyHash,
        lastAssemblyChars: entry.assembledText.length,
        lastEstimatedTokens: entry.estimatedTokens,
        dispatchCount: (existing?.dispatchCount ?? 0) + (snapshot ? 1 : 0),
        shadowCheckCount: (existing?.shadowCheckCount ?? 0) + (snapshot ? 1 : 0),
        shadowDiffCount:
          (existing?.shadowDiffCount ?? 0) + (snapshot && !compare.match ? 1 : 0),
        lastShadowDiff: compare.match
          ? (existing?.lastShadowDiff ?? "")
          : compare.diff,
        updatedAt: new Date(),
      };
      if (existing) {
        await db
          .update(schema.memberSessionContext)
          .set(ledgerValues)
          .where(eq(schema.memberSessionContext.id, existing.id));
      } else {
        await db.insert(schema.memberSessionContext).values({
          memberId: member.id,
          sessionId: args.session.id,
          ...ledgerValues,
        });
      }
    }
  } catch {
    // 影子账本只记录不生效：记录失败绝不影响发送本身。
  }
}

async function deleteBlobIfUnreferenced(
  ctx: Ctx,
  blobKey: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const [attachmentRef] = await db
    .select({ id: schema.attachments.id })
    .from(schema.attachments)
    .where(
      or(
        eq(schema.attachments.blobKey, blobKey),
        eq(schema.attachments.posterBlobKey, blobKey),
      ),
    )
    .limit(1);
  if (attachmentRef) return;
  const [claimRef] = await db
    .select({ claimKey: schema.imageGenerationClaims.claimKey })
    .from(schema.imageGenerationClaims)
    .where(eq(schema.imageGenerationClaims.resultBlobKey, blobKey))
    .limit(1);
  if (claimRef) return;
  await ctx.blobs.delete(blobKey).catch(() => undefined);
}

async function sessionCleanupBatch(ctx: Ctx, sessionId: number, mode: "delete" | "clear"): Promise<void> {
  const db = ctx.db<typeof schema>();
  const attachmentRows = await db.select({ blobKey: schema.attachments.blobKey, posterBlobKey: schema.attachments.posterBlobKey }).from(schema.attachments).where(eq(schema.attachments.sessionId, sessionId));
  const messageIdQuery = db.select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.sessionId, sessionId));
  const claimRows = await db.select({ resultBlobKey: schema.imageGenerationClaims.resultBlobKey }).from(schema.imageGenerationClaims).where(inArray(schema.imageGenerationClaims.anchorMessageId, messageIdQuery));
  const blobKeys = [...new Set([...attachmentRows.flatMap((r) => [r.blobKey, r.posterBlobKey].filter(Boolean) as string[]), ...claimRows.map((r) => r.resultBlobKey).filter(Boolean) as string[]])];
  const chainIdQuery = db.select({ id: schema.chainRuns.id }).from(schema.chainRuns).where(eq(schema.chainRuns.sessionId, sessionId));
  const discussionIdQuery = db.select({ id: schema.discussionRuns.id }).from(schema.discussionRuns).where(eq(schema.discussionRuns.sessionId, sessionId));
  const planIdQuery = db.select({ id: schema.planRuns.id }).from(schema.planRuns).where(eq(schema.planRuns.sessionId, sessionId));
  const statements: BatchItem<"sqlite">[] = [
    ...blobKeys.map((blobKey) => db.insert(schema.blobGcQueue).values({ blobKey, reason: mode === "delete" ? `删除会话 ${sessionId}` : `清空会话 ${sessionId}`, status: "pending" }).onConflictDoNothing()),
    db.delete(schema.chainSteps).where(inArray(schema.chainSteps.chainId, chainIdQuery)),
    db.delete(schema.discussionTurns).where(inArray(schema.discussionTurns.discussionId, discussionIdQuery)),
    db.delete(schema.planSteps).where(inArray(schema.planSteps.planId, planIdQuery)),
    db.delete(schema.imageRegenJobs).where(inArray(schema.imageRegenJobs.messageId, messageIdQuery)),
    db.delete(schema.imageGenerationClaims).where(inArray(schema.imageGenerationClaims.anchorMessageId, messageIdQuery)),
    db.delete(schema.messageExecutions).where(eq(schema.messageExecutions.sessionId, sessionId)),
    db.delete(schema.chainRuns).where(eq(schema.chainRuns.sessionId, sessionId)),
    db.delete(schema.discussionRuns).where(eq(schema.discussionRuns.sessionId, sessionId)),
    db.delete(schema.planRuns).where(eq(schema.planRuns.sessionId, sessionId)),
    db.delete(schema.checkpoints).where(eq(schema.checkpoints.sessionId, sessionId)),
    db.delete(schema.queuedSends).where(eq(schema.queuedSends.sessionId, sessionId)),
    db.delete(schema.directDispatches).where(eq(schema.directDispatches.sessionId, sessionId)),
    db.delete(schema.hubDispatches).where(eq(schema.hubDispatches.sessionId, sessionId)),
    db.delete(schema.summaryVersions).where(eq(schema.summaryVersions.sessionId, sessionId)),
    db.delete(schema.memberSessionContext).where(eq(schema.memberSessionContext.sessionId, sessionId)),
    db.delete(schema.contextDispatchSnapshots).where(eq(schema.contextDispatchSnapshots.sessionId, sessionId)),
    db.delete(schema.attachments).where(eq(schema.attachments.sessionId, sessionId)),
    db.delete(schema.messages).where(eq(schema.messages.sessionId, sessionId)),
    db.delete(schema.appMeta).where(or(
      like(schema.appMeta.key, `hub-watermark:%:${sessionId}`),
      like(schema.appMeta.key, `identity-doc-sent:%:${sessionId}`),
      ...(mode === "delete" ? [eq(schema.appMeta.key, `hub-session-channel:${sessionId}`)] : []),
    )),
  ];
  if (mode === "delete") {
    statements.push(db.delete(schema.sessions).where(eq(schema.sessions.id, sessionId)));
  } else {
    statements.push(db.update(schema.sessions).set({
      contextSummary: "", summaryUpToMessageId: null, summaryUpdatedAt: null, summaryStatus: "none",
      summaryRequestedUpToMessageId: null, summaryRequestedAt: null, summaryRequestId: null,
      recallMessageIds: "[]", draftText: "", draftRevision: 0,
    }).where(eq(schema.sessions.id, sessionId)));
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  await processBlobGc(ctx, 100).catch(backgroundError("blob GC", undefined));
}

async function loadSessionHistory(
  ctx: Ctx,
  sessionId: number,
): Promise<(MessageRow & { attachments: AttachmentInfo[] })[]> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.sessionId, sessionId),
        isNull(schema.messages.supersededAt),
      ),
    )
    .orderBy(asc(schema.messages.id));
  const byMessage = await loadAttachmentsByMessage(
    ctx,
    rows.map((row) => row.id),
    true,
  );
  return rows.map((row) => ({
    ...row,
    attachments: byMessage.get(row.id) ?? [],
  }));
}

// A member is mentioned when the text contains @<full name>,
// @<account name> for a Muse seat (@liangzaizhenshuai), or @<word of
// the name> for multi-word names like 智谱 GLM (@智谱 / @GLM work) and
// Muse 执行一号 (@执行一号）. Bare @Muse is ambiguous across the three
// Muse seats, so it only ever means the host; @总管 works too.
function mentionAliases(member: MemberRow): string[] {
  const aliases = new Set<string>([member.name.toLowerCase()]);
  // @智谱GLM (no space) for a multi-word name like 智谱 GLM.
  aliases.add(member.name.replace(/\s+/g, "").toLowerCase());
  if (member.accountName) aliases.add(member.accountName.toLowerCase());
  // Image seats share their vendor's name with the text seat
  // (OpenAI / OpenAI 生图， Gemini / Gemini 生图）: the bare vendor
  // word (@OpenAI, @Gemini) always means the text seat, and bare
  // @生图 is ambiguous between the two image seats — so an image
  // seat is only called by its full name (@OpenAI生图 / @Gemini 生图）
  // or by a model name (@gpt-image-2.6-flare, @gemini-nano-banana-3).
  if (!isImageSeat(member)) {
    for (const part of member.name.split(/\s+/)) {
      if (part.length < 2) continue;
      if (part.toLowerCase() === "muse" && !member.isHost) continue;
      aliases.add(part.toLowerCase());
    }
  }
  // 执行号口语叫法通用化：@muse 三号 / @muse三号 / @三号（后续
  // 执行号同样，与流水线 chainAliases 一致）。注意绝不加裸
  // 「执行」别名：那会让 @执行三号 同时勾上所有执行号。带号
  // 数的别名彼此不为前缀子串（执行一号/一号 vs 执行三号/三号
  // 互不包含），@Muse 执行三号 只命中三号（总管的 @muse 是
  // 同位置短前缀，被 mentionedTargets 的最长匹配过滤掉）。
  const executorMatch = member.name.match(/执行(.+?)号/);
  if (executorMatch?.[1]) {
    aliases.add(`${executorMatch[1]}号`);
    aliases.add(`muse ${executorMatch[1]}号`);
    aliases.add(`muse${executorMatch[1]}号`);
    aliases.add(`muse 执行${executorMatch[1]}号`);
  }
  // @GLM-5.3 / @glm-5.3-flash style: the model label and model name
  // also call the seat (and pin that model for this message).
  for (const option of parseModelOptions(member)) {
    // 停用的模型不可被 @模型名 调用（与选择菜单一致）。
    if (!option.enabled) continue;
    aliases.add(option.label.toLowerCase());
    aliases.add(option.modelName.toLowerCase());
  }
  return [...aliases];
}

// Members called by @-mention, with the model pinned when the mention
// named one (@GLM-5.3 pins glm-5.3 for this message only; the picker
// selection is unchanged). Longest label first so @GLM-5.3-Flash is
// never read as @GLM-5.3.
// @ 提及边界：代码块/行内代码/引用行里的 @ 是讨论不是调用，
// 邮箱式 a@GLM.com、@GLMxyz 这类无边界子串不触发付费成员。
function maskProtectedText(content: string): string {
  let masked = content
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length))
    .replace(/^>.*$/gm, (m) => " ".repeat(m.length))
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => " ".repeat(m.length));
  const pairs: Record<string, string> = { "「": "」", "『": "』", "“": "”", "《": "》", '"': '"' };
  const chars = [...masked];
  for (let i = 0; i < chars.length; i += 1) {
    const close = pairs[chars[i] ?? ""];
    if (!close) continue;
    const end = chars.indexOf(close, i + 1);
    if (end === -1) break;
    for (let j = i; j <= end; j += 1) chars[j] = " ".repeat((chars[j] ?? " ").length);
    i = end;
  }
  return chars.join("");
}
function maskNonMentionText(content: string): string { return maskProtectedText(content); }

function findMentionIndex(lowered: string, alias: string): number {
  const needle = `@${alias}`;
  let from = 0;
  for (;;) {
    const index = lowered.indexOf(needle, from);
    if (index < 0) return -1;
    const before = index > 0 ? (lowered[index - 1] ?? "") : "";
    const after = lowered[index + needle.length] ?? "";
    // 前面紧贴字母/数字/._%+- 是邮箱或标识符的一部分。
    const beforeBad = /[a-z0-9._%+\-]/.test(before);
    // 后面紧贴拉丁字母/数字/_/- 说明是更长的词（@GLMxyz）；
    // 中文指令紧贴（@执行一号去生成）是正常说法，放行。
    const afterBad = /[a-z0-9_\-]/.test(after);
    if (!beforeBad && !afterBad) return index;
    from = index + 1;
  }
}

function mentionedTargets(
  content: string,
  members: MemberRow[],
): { member: MemberRow; modelOverride: string | null }[] {
  const lowered = maskNonMentionText(content).toLowerCase();
  const matches: {
    member: MemberRow;
    modelOverride: string | null;
    index: number;
    length: number;
  }[] = [];
  for (const member of members) {
    if (member.kind !== "ai" || member.hidden) continue;
    const options = [...parseModelOptions(member)]
      .filter((option) => option.enabled)
      .sort((a, b) => b.label.length - a.label.length);
    const pinned = options.find(
      (option) =>
        findMentionIndex(lowered, option.label.toLowerCase()) >= 0 ||
        findMentionIndex(lowered, option.modelName.toLowerCase()) >= 0,
    );
    if (pinned) {
      const labelIndex = findMentionIndex(lowered, pinned.label.toLowerCase());
      const modelIndex = findMentionIndex(
        lowered,
        pinned.modelName.toLowerCase(),
      );
      const useLabel =
        labelIndex >= 0 &&
        (modelIndex < 0 || pinned.label.length >= pinned.modelName.length);
      matches.push({
        member,
        modelOverride: pinned.modelName,
        index: useLabel ? labelIndex : modelIndex,
        length: (useLabel ? pinned.label : pinned.modelName).length + 1,
      });
      continue;
    }
    let best: { index: number; length: number } | null = null;
    for (const alias of mentionAliases(member)) {
      const index = findMentionIndex(lowered, alias);
      if (index >= 0 && (!best || alias.length + 1 > best.length)) {
        best = { index, length: alias.length + 1 };
      }
    }
    if (best) {
      matches.push({ member, modelOverride: null, ...best });
    }
  }
  // A shorter alias that is just the prefix of a longer match at the
  // same spot is not a separate call: @OpenAI生图 calls only the
  // image seat (not the OpenAI text seat via @OpenAI), and
  // @gemini-nano-banana-3 calls only Gemini 生图 (not Gemini text).
  return matches
    .filter(
      (match) =>
        !matches.some(
          (other) =>
            other.member.id !== match.member.id &&
            other.index === match.index &&
            other.length > match.length,
        ),
    )
    .map(({ member, modelOverride }) => ({ member, modelOverride }));
}

function seatLabel(member: MemberRow): string {
  return member.accountName
    ? `${member.name}（${member.accountName}）`
    : member.name;
}

// Wake the manager agent (this account, Muse 总管） for a queued
// message. The prompt names exactly who was called: the manager answers
// for itself, relays executor tasks through the user's Muse Hub, and
// calls connected external models' real APIs through their registered
// secure connectors, writing each genuine reply back under that
// member's identity. It must never invent a reply for anyone.
async function notifyManager(
  ctx: Ctx,
  messageId: number,
  session: { id: number; title: string } | null,
  targets: MemberRow[],
  dedupeKey: string,
): Promise<boolean> {
  const hostCalled = targets.some((member) => member.isHost);
  const executorsCalled = targets.filter((member) => isHubSeat(member));
  const externalCalled = targets.filter((member) => isExternalConnected(member));
  const targetText =
    targets.length > 0 ? targets.map(seatLabel).join("、") : "Muse 总管";
  const instructions = [
    `AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）的会话「${session?.title ?? DEFAULT_SESSION_TITLE}」（sessionId: ${session?.id ?? "未知"}）里有一条用户消息（id: ${messageId}）在等处理，用户叫的是：${targetText}。`,
    "请用 artifact.invoke_action 调用该空间的 listPendingMessages 读取待处理队列；每条都带 targetMembers / remainingTargetMembers（被叫成员的 id、名称、providerType、modelName、endpointUrl、connectionStatus 和 soulText）、sessionId、会话标题，以及结构化上下文：contextScope（full 完整会话 / member 仅与该成员相关 / question 仅当前问题）、pinnedContext（置顶背景）、contextSummary（早期对话压缩摘要）、contextMessages（摘要之后的消息原文）、estimatedTokens（估算）、contextsByMember（每位被叫成员各自组装好的 assembledText）和 executions（每位被叫成员的执行记录：memberId / executionId / attempt / route / status）。只按对应会话的上下文理解，不要把不同会话串在一起。",
    "开始处理前可调用 markHandled（status 传 processing）。",
    "速度纪律：被叫的外部模型有多个时并行调用（同一轮里同时发起，不要一个等一个串行），谁先返回就先用 postMemberMessage 写回谁，不要等齐了再一起发。remainingTargetMembers 里没有的成员不要调用——已填 API Key 的座位由空间后端直连并行调用，不经你中转；直连凭据解不开或直连被 SSRF/DNS 网络守卫误杀时空间会自动改走总管中转、其他直连失败经用户点「改走总管中转重试」后，才会重新出现在 remainingTargetMembers 里。",
    "写回纪律（必须带 executionId）：用 postHostMessage / postMemberMessage 写回任何一位成员（含你自己总管）的回复时，executionId 必须传 listPendingMessages 该条 pending 的 executions 数组里该 memberId 对应的 executionId（按 memberId 取，不要猜、不要传别人的）；只传 revision 不算数。若写回返回 accepted:false 且带 executionId，说明这次写回未被接受（多半是没带或带错 executionId）：不要重新调用上游模型/执行号，把同一份内容（content、images、usage 等原样）带上返回值里的 executionId 原样重试一次即可；accepted:true 才算写回成功。",
  ];
  if (executorsCalled.length > 0) {
    instructions.push(
      `其中 ${executorsCalled.map(seatLabel).join("、")} 不在本空间内在线：请通过 Muse Hub 把任务分别派给对应账号（在 Hub 频道里 @ 对应成员，只派他那部分，不要 @all），上下文里有图片时（listPendingMessages 的 imageAttachments 非空），先用 getAttachmentImage 取图，把图片本体随 Hub 消息附件一同发给执行号（Hub 网页/频道附图），不要只发文件名，并写清附件 file_id 让他用 VM 里的 hubctl 端到端取文件（python3 your_files/.hub/hubctl.py fetch <file_id> your_files/<文件名>，校验 sha256）；严禁把文件上传到任何第三方文件托管或生成无密码分享链接（SwissTransfer、catbox 等一律禁止），没有 Wang 明确指令不得把文件传出我们自己的系统；实在附不了图，就把画面要点转述并明确告诉执行号他没看到原图、评价只能依据转述。等他们真实回复后，用 postMemberMessage 以该成员身份把回复写回本会话（memberId 传该成员 id，content 为他的回复正文，replyToMessageId 传 ${messageId}，sessionId 传该会话 id，executionId 传 executions 里该 memberId 的 executionId）。绝不要替执行号编造回复；Hub 不通或对方没回，就如实以总管身份说明。`,
    );
  }
  for (const member of externalCalled) {
    const modelText = member.modelName ? `模型 ${member.modelName}` : "模型名见 targetMembers";
    const endpointText = member.endpointUrl ? `，接口 ${member.endpointUrl}` : "";
    if (isImageSeat(member)) {
      const isOpenAiImage = member.providerType === "openai-image";
      const helperText = isOpenAiImage
        ? `OpenAI 生图已通过 CodexAuv 中转站（custom.codexauv-openai-image 连接器，与文本 OpenAI 是两个 Key）接通并真实验证：运行 python3 ~/workspace/custom-connectors/custom.codexauv-openai-image/bin/image.py generate，从 stdin 传 JSON {"model": "${member.modelName}", "prompt": "<画面描述>", "size": "1024x1024", "quality": "low", "out": "<保存图片的本地路径，如 /tmp/roundtable-image.png>"}，model 必须用用户这次选的 ${member.modelName}（gpt-image-2.6-flare 快速出图、实测约 26 秒 / gpt-image-2.6-sunburst 精细），用户没指定尺寸/画质就用 1024x1024 + low，指定了就按用户说的传。密钥在保险箱里，不要向用户索要、不要写进空间。`
        : `Gemini 生图已通过 CodexAuv 中转站（custom.codexauv-gemini-image 连接器，与文本 Gemini 是两个 Key）接通并真实验证：运行 python3 ~/workspace/custom-connectors/custom.codexauv-gemini-image/bin/image.py generate-native（必须用这个 Gemini 原生端点子命令，OpenAI 风格端点对这个分组不可用），从 stdin 传 JSON {"model": "${member.modelName}", "prompt": "<画面描述>", "out": "<保存图片的本地路径，如 /tmp/roundtable-image.png>"}，model 必须用用户这次选的 ${member.modelName}（gemini-nano-banana-3 最新、实测约 20 秒 / gemini-nano-banana-2.1 上一代）。用户带了参考图时再加 "reference_images": ["<参考图本地路径>", ...]。密钥在保险箱里，不要向用户索要、不要写进空间。`;
      instructions.push(
        `其中 ${member.name}（memberId: ${member.id}，${modelText}${endpointText}）是生图座位（requestKind=image），这次是生图请求，不是聊天：用户要的是生成一张图片，经你调用生图 API 后把图片发回本会话。${helperText}画面描述（prompt）以 listPendingMessages 该条 content 的用户原文为准：原文已经是完整画面描述就原样用；原文里有「刚才那张 / 上一版 / 这个风格」这类指代时，结合该成员 contextsByMember 的上下文把指代展开成完整画面描述再传，但不要把整段对话塞进 prompt、不要擅自改用户要的画面。用户这条消息带了图片附件（attachments 里 kind=image）就是图生图/改图参考：先用 getAttachmentImage（attachmentId 传该附件 id）取字节存到本地（attachments 里的 url 是空间相对路径、外部取不到，不要用 url 下载），Gemini 生图按上面 reference_images 传本地路径；OpenAI 生图 helper 不支持参考图时，把参考图的画面要点写进 prompt 并在回发文字里说明是按描述重绘、不是直接改原图，不要假装改了原图。付费防重：同一条消息只许调用一次生图 API；若不确定上次是否已生成（超时/中断/重试本任务），先查本会话是否已有该成员对这条消息的图片回复，有就不要再生成，绝不为验证效果重复生成。生成成功后，用 postMemberMessage 以 ${member.name} 身份把图片发回本会话：memberId 传 ${member.id}，replyToMessageId 传 ${messageId}，sessionId 传该会话 id，executionId 传 executions 里该 memberId 的 executionId，images 传 [{"dataBase64": "<生成图片文件的 base64>", "filename": "<文件名，如 openai-image.png>", "mimeType": "image/png"}]（mimeType 按实际图片格式），content 可留空或写一句简短说明（不要自己加模型名前缀，空间会按这次选的模型标注发送者）。生成失败（通道、余额、限流、内容拦截等）时绝不要伪造图片或拿别的图冒充：用 postMemberMessage 以 ${member.name} 身份发一条文字说明失败原因（content 写清原因、不带 images，executionId 传 executions 里该 memberId 的 executionId），队列照常完成。`,
      );
      continue;
    }
    const callText = isOpenAiSeat(member)
      ? `OpenAI 已通过 CodexAuv 中转站（custom.codexauv-openai 连接器）接通并验证：运行 python3 ~/workspace/custom-connectors/custom.codexauv-openai/bin/openai.py chat，从 stdin 传 JSON {"model": "${member.modelName}", "thinking": true, "messages": [{"role": "system", "content": "<该成员 soulText，没有就写他的角色>"},{"role": "user", "content": "<该成员在 contextsByMember 里的 assembledText 原文>"}]}，model 必须用用户这次选的 ${member.modelName}（gpt-6.2-sol 日常主力 / gpt-6.3-astra 旗舰），取输出 JSON 的 content 作为回复正文，不要把 reasoning_content 发进群里。密钥在保险箱里，不要向用户索要、不要写进空间。`
      : isDeepSeek(member)
      ? `DeepSeek 已通过 custom.deepseek 连接器接通并验证：运行 python3 ~/workspace/custom-connectors/custom.deepseek/bin/deepseek.py chat，从 stdin 传 JSON {"model": "${member.modelName}", "thinking": true, "reasoning_effort": "high", "messages": [{"role": "system", "content": "<该成员 soulText，没有就写他的角色>"},{"role": "user", "content": "<该成员在 contextsByMember 里的 assembledText 原文>"}]}，model 必须用用户这次选的 ${member.modelName}，取输出 JSON 的 content 作为回复正文。密钥在保险箱里，不要向用户索要、不要写进空间。`
      : isGlmSeat(member)
        ? `智谱 GLM 已通过 CodexAuv 中转站（custom.codexauv 连接器）接通并验证：运行 python3 ~/workspace/custom-connectors/custom.codexauv/bin/codexauv.py chat，从 stdin 传 JSON {"model": "${member.modelName}", "thinking": true, "messages": [{"role": "system", "content": "<该成员 soulText，没有就写他的角色>"},{"role": "user", "content": "<该成员在 contextsByMember 里的 assembledText 原文>"}]}，model 必须用用户这次选的 ${member.modelName}（thinking 默认开、推理程度 high，不要为了快关思考；速度靠并行调用），取输出 JSON 的 content 作为回复正文，不要把 reasoning_content 发进群里。密钥在保险箱里，不要向用户索要、不要写进空间。`
        : isGeminiSeat(member)
          ? `Gemini 已通过 CodexAuv 中转站（custom.codexauv-gemini 连接器）接通并验证：运行 python3 ~/workspace/custom-connectors/custom.codexauv-gemini/bin/gemini.py chat，从 stdin 传 JSON {"model": "${member.modelName}", "stream": true, "thinking": true, "messages": [{"role": "system", "content": "<该成员 soulText，没有就写他的角色>"},{"role": "user", "content": "<该成员在 contextsByMember 里的 assembledText 原文>"}]}，model 必须用用户这次选的 ${member.modelName}（默认 gemini-4-neon；gemini-4-hydrogen 通道已恢复可用，gemini-4-carbon 仍可能 503 账号池耗尽待恢复，调用失败就如实说明，不要换模型冒充），取输出 JSON 的 content 作为回复正文。密钥在保险箱里，不要向用户索要、不要写进空间。`
          : `请通过该服务商已注册的安全连接器调用其真实 API（${modelText}${endpointText}），把该成员 soulText（没有就用他的角色）作为 system/角色文本、把该成员在 contextsByMember 里的 assembledText 原文作为 user 内容；密钥只走保险箱/连接器，不要向用户索要、不要写进空间。若该成员其实没有可用的安全调用通道，不要编造回复，如实以总管身份说明。`;
    instructions.push(
      `其中 ${member.name}（memberId: ${member.id}，${modelText}${endpointText}）是已接入的外部模型，经你调用 API 回复，不在本空间内直接在线。${callText}拿到真实回复后，用 postMemberMessage 以 ${member.name} 身份写回本会话（memberId 传 ${member.id}，content 为 API 回复正文，不要改写成你自己的话、不要自己加模型名前缀，空间会按这次选的模型标注发送者，replyToMessageId 传 ${messageId}，sessionId 传该会话 id，executionId 传 executions 里该 memberId 的 executionId）。API 调用失败（余额、限流、网络等）时不要编造他的回复，如实以总管身份说明失败原因。`,
    );
  }
  if (externalCalled.some((member) => !isImageSeat(member))) {
    instructions.push(
      "身份文档纪律（文本模型）：contextsByMember 每份组装开头都有该成员的身份文档（Markdown，他是谁/角色、在「CY与AI伙伴们」圆桌开会、成员名单、Wang 指挥、发言全桌可见不要说「发给另一个模型看」、输出规范结论先行且交付物单独成块）+「本次派发」一行（会话/单聊或群聊/本次模型/当前名单）——原生多轮时在 systemContext 首段、整段回退时在 assembledText 开头。原样带上、不要删改或替他复述，也不要把身份文档写进他的回复正文。identityDocMode=omitted 的 Muse 组装是增量派发、文档已在该会话首次发送过，不要自行补写。",
    );
  }
  if (hostCalled) {
    instructions.push(
      "你自己（Muse 总管）被叫到了：你在「CY与AI伙伴们」圆桌主持，发言 Wang 和所有成员都能看到；结论先行简洁，交付物（提示词/代码/文案）单独成块干净可被下一位成员直接取用，引用他人观点点名，不要说「发给另一个模型看」。",
      "你自己（Muse 总管）被叫到了：需要时可以把任务拆成互不依赖的子任务，经 Muse Hub 分别派给各执行号账号并行做，先用 postMemberMessage 写回他们的真实回复（executionId 传 executions 里该 memberId 的 executionId），最后用 postHostMessage 发你的汇总（replyToMessageId 传对应用户消息 id，sessionId 传该会话 id，executionId 传 executions 里你自己（总管 memberId）的 executionId）；简单任务直接自己回复即可，不要为了分工而分工。",
    );
  } else if (executorsCalled.length > 0 || externalCalled.length > 0) {
    instructions.push(
      "这次没叫你（总管）回答：只负责转发/调用 API 并写回被叫成员的真实回复，不要额外以总管身份抢答；队列会在被叫成员都回复后自动标记完成。",
    );
  }
  if (externalCalled.some((member) => !isImageSeat(member))) {
    instructions.push(
      "附件纪律（文本模型）：若 listPendingMessages 该条 attachments 非空，文本类附件正文已标注文件名包含在 assembledText 里。图片在 imageAttachments 里（含历史/生成图）：先用 getAttachmentImage（attachmentId 传附件 id）取字节存本地，再按多模态方式随 API 请求发送给支持视觉的模型（targetMembers 里 visionSupport=yes 的：OpenAI/Gemini；messages 的 user content 用 [{type:text,text:assembledText},{type:image_url,image_url:{url:data:<mime>;base64,<字节>}}] 形式，helper 不支持图片输入时把图片文件路径按其说明传）。visionSupport=no（DeepSeek）不要发图、也不要假装看过，要在回复里明确说明该模型看不到图片；visionSupport=unknown（GLM）先按多模态发，被接口拒绝再降级纯文本并在回复里说明图片没送达。只发文件名让成员评价图片是错的。PDF 等未提取正文的文件不要假装读过。附件计入上下文估算，发送预览里有清单。",
      "上下文纪律（讨论场景，文本模型）：外部模型必须看到和大家同一份原始材料。优先原生多轮组装：system = 该成员 soulText（没有就用他的角色）+ contextsByMember 里该成员的 systemContext（身份文档首段 + 全局圆桌背景 + 置顶 + 结构化摘要 + 回读原文 + 旧消息索引）；历史按 contextMessages 顺序逐条发 role（该成员自己的旧回复用 assistant 且只发 content，用户与别的成员发言用 user 且发 text 渲染行）；最后一条 user 发 currentText（当前问题原文，图片多模态块附在这条）。helper 不支持多条 messages 时才回退整段 assembledText 作单条 user（两者等价）。不要先总结/改写用户的问题、不要增删上下文、不要把其他会话串进来。成员回复末尾若有 [[回读:#id]] 标记，原样保留写回，空间会自动登记下一轮补原文。只有用户明确让你拆任务派活时，才另外写任务简报（目标、约束、交付标准），不要用简报代替讨论问题。生图座位不适用这一条，按上面生图说明用用户原文作画面描述。",
    );
  }
  instructions.push(
    "工具纪律（智能体）：listPendingMessages 该条 toolsEnabled=true 时，外部文本座位这次开启了联网/工具——调用其 API 必须带上该条 toolDefinitions 作为 tools 参数（helper 支持透传就透传，不支持就直接按连接器文档调 API 带 tools），让模型自己决定调用 web_search/fetch_url/current_time/search_session_history/calculator/weather/exchange_rate/translate/unit_convert/date_calc（全部只读；天气/汇率/翻译走免费公开接口、结果自带来源标注）；模型返回 tool_calls 时逐个用 executeTool（sessionId 传该会话 id、tool 传工具名、args 传模型给的参数）真实执行，结果以 {role:tool, tool_call_id, content:结果text} 回喂继续调用，上限 6 步，usage 各轮累计、轨迹每步记 {step,tool,argsSummary,resultSummary,durationMs,ok} 经 postMemberMessage 的 toolTrace 写回。通道/helper 不支持 tools 时降级先搜后答：executeTool web_search 按用户问题搜一次，把材料注入 user 内容再调用，回复开头标注「该通道不支持模型自主调用工具，本次已降级为先搜后答」；搜索未配置 Key（executeTool 返回不可用）时如实说明未联网、提醒去指挥台填 Tavily/Brave Key，绝不假装联网或编造来源。toolsEnabled=false 时不要带 tools、不要替模型联网。",
    "不要冒充待接入（connectionStatus=pending）成员；已接入的外部模型必须真实调用 API 后再以其身份写回，模型必须用 targetMembers 里该成员的 modelName（用户这次选的那个）。",
    "回复发进群里即可，不需要在主对话里另外汇报；只有在无法完成时才说明原因。",
  );
  try {
    const result = await ctx.agent.spawnTask(instructions.join(""), { dedupeKey });
    return result.ok;
  } catch {
    return false;
  }
}

function validateEndpoint(endpointUrl: string | null): string | null {
  if (!endpointUrl) return null;
  if (!/^https?:\/\//i.test(endpointUrl)) {
    throw new Error("接口地址需要以 http:// 或 https:// 开头");
  }
  return endpointUrl;
}

async function assertNameAvailable(
  ctx: Ctx,
  name: string,
  excludeId: number | null,
): Promise<void> {
  const members = await loadMembers(ctx);
  const clash = members.find(
    (member) =>
      member.id !== excludeId && member.name.toLowerCase() === name.toLowerCase(),
  );
  if (clash) {
    throw new Error(`已经有一位叫「${name}」的成员了，换个名字吧`);
  }
}

function toApproval(
  row: ApprovalRow,
  members: MemberRow[],
): z.infer<typeof approvalSchema> {
  return {
    id: row.id,
    title: row.title,
    detail: row.detail,
    memberId: row.memberId,
    hubInteractionId: row.hubInteractionId,
    memberName:
      members.find((member) => member.id === row.memberId)?.name ?? null,
    status: row.status,
    decisionNote: row.decisionNote,
    relayStatus: row.relayStatus,
    decisionId: row.decisionId ?? null,
    decisionSyncStatus: row.decisionSyncStatus ?? "none",
    decisionSyncError: row.decisionSyncError ?? null,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
  };
}

// Hub /respond 没有已知的幂等键契约（hub.ts 只核实了
// {action,note} 请求体；加未知字段可能被 FastAPI 校验拒绝，
// 不猜）。端到端幂等靠对账：GET /api/interactions 的
// item.status 是 Hub 侧真实状态（syncHub 镜像审批就靠它），
// 重发 respond 前先查——Hub 已是同一决定就只补本地落账、
// 不再 POST；Hub 仍 pending 才说明上次没被处理、可安全发；
// Hub 是相反决定或查不到/查失败一律不盲发，落 unknown
// 待人工确认。
type HubDecisionReconcile =
  | { kind: "already"; hubStatus: string }
  | { kind: "pending" }
  | { kind: "conflict"; hubStatus: string }
  | { kind: "not_found" };
async function reconcileHubDecision(
  ctx: Ctx,
  hubInteractionId: number,
  decision: "approved" | "rejected",
): Promise<HubDecisionReconcile> {
  for (let page = 1; page <= 20; page += 1) {
    const result = await hubCall<{ items: HubInteraction[] }>(
      ctx,
      `/api/interactions?page=${page}&page_size=50`,
      {},
      "对账 Hub 审批",
    );
    const items = result.items ?? [];
    const item = items.find((entry) => entry.id === hubInteractionId);
    if (item) {
      if (item.status === decision) return { kind: "already", hubStatus: item.status };
      if (item.status === "pending") return { kind: "pending" };
      // expired 在镜像里按 rejected 处理：本地决定 rejected
      // 时视为已生效；approved 撞上 expired 是冲突。
      if (item.status === "expired" && decision === "rejected") {
        return { kind: "already", hubStatus: item.status };
      }
      return { kind: "conflict", hubStatus: item.status };
    }
    if (items.length < 50) break;
  }
  return { kind: "not_found" };
}

// respond 已发出但结果未知（超时/5xx/Hub 已接受但本地连续
// 落账失败）：落 unknown 待对账，绝不标 failed 误导成
// 「Hub 没收到、放心重发」。
async function markDecisionSyncUnknown(
  ctx: Ctx,
  approvalId: number,
  decisionId: string,
  message: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.batch([
    db.update(schema.approvals).set({ decisionSyncStatus: "unknown", decisionSyncError: message, updatedAt: new Date() }).where(and(eq(schema.approvals.id, approvalId), eq(schema.approvals.decisionId, decisionId))),
    db.update(schema.approvalDecisionEvents).set({ syncStatus: "unknown", syncError: message, updatedAt: new Date() }).where(eq(schema.approvalDecisionEvents.decisionId, decisionId)),
  ]).catch(() => undefined);
}

function toTask(row: TaskRow, members: MemberRow[]): z.infer<typeof taskSchema> {
  return {
    id: row.id,
    title: row.title,
    detail: row.detail,
    assigneeMemberId: row.assigneeMemberId,
    hubTaskId: row.hubTaskId,
    assigneeName:
      members.find((member) => member.id === row.assigneeMemberId)?.name ??
      null,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Wake the manager agent for a command-console queue item (approval
// decision to relay, soul text to sync, task to dispatch).
async function notifyConsole(
  ctx: Ctx,
  prompt: string,
  dedupeKey: string,
): Promise<boolean> {
  try {
    const result = await ctx.agent.spawnTask(prompt, { dedupeKey });
    return result.ok;
  } catch {
    return false;
  }
}

// Post a reply under a reachable member's identity (a Muse seat, or a
// connected external model whose API reply the manager fetched) into the
// session the replied-to message belongs to, then settle the dispatch
// queue: the user message becomes "replied" only once every called
// reachable member has answered; while some are still outstanding it
// stays "processing". Replies from a member that was not called (e.g.
// an executor the manager split a host task to) are welcome and never
// settle the queue early.
type ReplyImage = {
  dataBase64: string;
  // Hub 附件分块下载直接带字节（大视频免 base64 往返与内存翻倍）；
  // 有 bytes 时 dataBase64 为空串，落库优先用 bytes。
  bytes?: Uint8Array;
  filename: string;
  mimeType: string;
};

// Store one reply attachment (generated image, or a Hub reply's
// image/file re-stored from Hub media) as an owned blob bound to the
// reply message, so it renders, opens large, downloads, and survives
// refresh exactly like a user-uploaded attachment.
async function storeReplyAttachment(
  ctx: Ctx,
  args: {
    sessionId: number;
    messageId: number;
    dataBase64: string;
    bytes?: Uint8Array;
    filename: string;
    mimeType: string;
    origin?: string;
  },
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const mimeType = mediaMimeOf(args.filename, args.mimeType || "application/octet-stream");
  let bytes: Uint8Array;
  if (args.bytes) {
    bytes = args.bytes;
  } else {
    try {
      const binary = atob(args.dataBase64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    } catch {
      throw new Error("附件没能读进来");
    }
  }
  if (bytes.length === 0) throw new Error("附件是空的");
  // 64MB 与 Hub 分块下载上限、前端在线播放上限对齐（旧 12MB
  // 会把刚分块拉回来的大视频又挡在落库这一步）。
  if (bytes.length > 64 * 1024 * 1024) {
    throw new Error("附件超过 64MB，没能同步进空间");
  }
  const filename = args.filename.trim() || "附件";
  const kind = attachmentKind(filename, mimeType);
  let textContent =
    kind === "text"
      ? new TextDecoder("utf-8", { fatal: false })
          .decode(bytes)
          .slice(0, MAX_EXTRACTED_TEXT_CHARS)
      : "";
  if (!textContent && mimeType === "application/pdf") {
    textContent = await extractPdfText(bytes, MAX_EXTRACTED_TEXT_CHARS).catch(
      () => "",
    );
  }
  const safeName = filename.replace(/[^\w.\-()\u3400-\u9fff]+/g, "_");
  const blobKey = `attachments/${args.sessionId}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
  await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
  let created: typeof schema.attachments.$inferSelect | undefined;
  try {
    [created] = await db
      .insert(schema.attachments)
      .values({
        messageId: args.messageId,
      sessionId: args.sessionId,
      blobKey,
      filename,
      mimeType,
      sizeBytes: bytes.length,
      kind,
      textContent,
        origin: args.origin ?? "",
      })
      .returning();
  } catch (error) {
    await ctx.blobs.delete(blobKey).catch(() => undefined);
    throw error;
  }
  if (!created) {
    await ctx.blobs.delete(blobKey).catch(() => undefined);
    throw new Error("附件没能存下来");
  }
  return created.id;
}

// 总管中转/总管回复的幂等键：同一轮（replyTo+member）并发或
// 重试写回只落一条；重新生成/编辑会先把旧回复标 superseded，
// 计数变化后新一轮用新键，不会被旧键挡住。

type ExecutionRow = typeof schema.messageExecutions.$inferSelect;
function requestHashOf(value: unknown): string { return strongHash(JSON.stringify(value)); }
async function latestExecution(ctx: Ctx, userMessageId: number, memberId: number): Promise<ExecutionRow | null> {
  const [row] = await ctx.db<typeof schema>().select().from(schema.messageExecutions)
    .where(and(eq(schema.messageExecutions.userMessageId, userMessageId), eq(schema.messageExecutions.memberId, memberId)))
    .orderBy(desc(schema.messageExecutions.id)).limit(1);
  return row ?? null;
}
async function createExecutions(ctx: Ctx, args: {
  message: MessageRow; members: MemberRow[]; route?: string;
  assemblies?: Assembly[]; planId?: number | null; planStepId?: number | null;
  chainStepId?: number | null; discussionTurnId?: number | null;
}): Promise<Map<number, ExecutionRow>> {
  const db = ctx.db<typeof schema>(); const out = new Map<number, ExecutionRow>();
  for (const member of args.members) {
    const latest = await latestExecution(ctx, args.message.id, member.id);
    if (latest && latest.revision === (args.message.revision ?? 1) && ["pending", "processing"].includes(latest.status)) { out.set(member.id, latest); continue; }
    const attempt = latest && latest.revision === (args.message.revision ?? 1) ? latest.attempt + 1 : 1;
    const assembly = args.assemblies?.find((entry) => entry.memberId === member.id);
    const estimated = assembly?.calibratedEstimatedTokens || assembly?.estimatedTokens || args.message.contextEstimatedTokens || 0;
    const reserved = assembly?.reservedTokens || estimated + Math.min(8000, Math.max(800, Math.round(estimated * 0.35)));
    try {
      const [row] = await db.insert(schema.messageExecutions).values({
        userMessageId: args.message.id, sessionId: args.message.sessionId ?? 0, memberId: member.id,
        revision: args.message.revision ?? 1, attempt, route: args.route ?? "pending", status: "pending",
        sourceKey: `exec:${args.message.id}:${member.id}:r${args.message.revision ?? 1}:a${attempt}`,
        toolsEnabled: args.message.toolsEnabled, estimatedInputTokens: estimated, reservedTokens: reserved,
        planId: args.planId ?? null, planStepId: args.planStepId ?? null,
        chainStepId: args.chainStepId ?? args.message.chainStepId ?? null,
        discussionTurnId: args.discussionTurnId ?? null,
      }).returning();
      if (row) out.set(member.id, row);
    } catch {
      const raced = await latestExecution(ctx, args.message.id, member.id);
      if (raced) out.set(member.id, raced);
    }
  }
  return out;
}
async function settleExecution(ctx: Ctx, executionId: number, status: "replied" | "failed" | "cancelled" | "superseded", patch: Partial<ExecutionRow> = {}): Promise<boolean> {
  const rows = await ctx.db<typeof schema>().update(schema.messageExecutions).set({
    status, error: patch.error ?? null, replyMessageId: patch.replyMessageId ?? null,
    actualInputTokens: patch.actualInputTokens ?? null, actualOutputTokens: patch.actualOutputTokens ?? null,
    actualTotalTokens: patch.actualTotalTokens ?? null, settledAt: new Date(), updatedAt: new Date(),
  }).where(and(eq(schema.messageExecutions.id, executionId), inArray(schema.messageExecutions.status, ["pending", "processing"]))).returning({ id: schema.messageExecutions.id });
  return rows.length > 0;
}
async function cancelExecutions(ctx: Ctx, message: MessageRow, memberId: number | null, status: "cancelled" | "superseded", reason: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const targets = memberId !== null ? [memberId] : parseTargetIds(message.targetMemberIds);
  for (const targetId of targets) {
    const latest = await latestExecution(ctx, message.id, targetId);
    if (!latest) {
      // 历史消息没有执行行时也落墓碑，迟到回复不能凭“无记录”绕过停止/编辑。
      await db.insert(schema.messageExecutions).values({
        userMessageId: message.id, sessionId: message.sessionId ?? 0, memberId: targetId,
        revision: message.revision ?? 1, attempt: 1, route: "legacy", status,
        sourceKey: `exec:${message.id}:${targetId}:r${message.revision ?? 1}:a1`, error: reason,
        toolsEnabled: message.toolsEnabled, settledAt: new Date(),
      }).onConflictDoNothing();
    } else if (["pending", "processing"].includes(latest.status)) {
      await settleExecution(ctx, latest.id, status, { error: reason });
    }
  }
}
async function updateExecutionRoute(ctx: Ctx, userMessageId: number, memberId: number, route: string, status: "pending" | "processing" | "failed" = "processing", error: string | null = null): Promise<void> {
  const latest = await latestExecution(ctx, userMessageId, memberId);
  if (!latest || !["pending", "processing"].includes(latest.status)) return;
  await ctx.db<typeof schema>().update(schema.messageExecutions).set({ route, status, error, updatedAt: new Date(), ...(status === "failed" ? { settledAt: new Date() } : {}) })
    .where(and(eq(schema.messageExecutions.id, latest.id), inArray(schema.messageExecutions.status, ["pending", "processing"])));
}
async function processBlobGc(ctx: Ctx, limit = 50): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.blobGcQueue).where(inArray(schema.blobGcQueue.status, ["pending", "failed"])).orderBy(asc(schema.blobGcQueue.id)).limit(limit);
  let done = 0;
  for (const row of rows) {
    const [att] = await db.select({ id: schema.attachments.id }).from(schema.attachments).where(or(eq(schema.attachments.blobKey, row.blobKey), eq(schema.attachments.posterBlobKey, row.blobKey))).limit(1);
    const [claim] = await db.select({ claimKey: schema.imageGenerationClaims.claimKey }).from(schema.imageGenerationClaims).where(eq(schema.imageGenerationClaims.resultBlobKey, row.blobKey)).limit(1);
    if (att || claim) {
      await db.update(schema.blobGcQueue).set({ status: "retained", attempts: row.attempts + 1, updatedAt: new Date() }).where(eq(schema.blobGcQueue.id, row.id));
      continue;
    }
    try {
      await ctx.blobs.delete(row.blobKey);
      await db.update(schema.blobGcQueue).set({ status: "done", attempts: row.attempts + 1, error: null, updatedAt: new Date() }).where(eq(schema.blobGcQueue.id, row.id));
      done += 1;
    } catch (error) {
      await db.update(schema.blobGcQueue).set({ status: "failed", attempts: row.attempts + 1, error: error instanceof Error ? error.message : "blob 删除失败", updatedAt: new Date() }).where(eq(schema.blobGcQueue.id, row.id));
    }
  }
  return done;
}

async function relayReplySourceKey(ctx: Ctx, replyToMessageId: number | null, memberId: number, executionId?: number | null): Promise<string | undefined> {
  if (replyToMessageId === null) return undefined;
  if (executionId) return `relay-exec:${executionId}`;
  const latest = await latestExecution(ctx, replyToMessageId, memberId);
  return latest ? `relay-exec:${latest.id}` : `relay:${replyToMessageId}:${memberId}:legacy`;
}

async function postSeatReply(
  ctx: Ctx,
  seat: MemberRow,
  args: {
    content: string;
    replyToMessageId: number | null;
    sessionId: number | null;
    // Generated images an image seat （生图） posts back with its
    // reply, and image/file attachments a Hub reply carried: stored
    // as owned blobs bound to the reply message, so they render in
    // the conversation, open large, and download exactly like
    // user-uploaded attachments.
    images?: ReplyImage[];
    files?: ReplyImage[];
    usage?: {
      inputTokens: number | null;
      outputTokens: number | null;
      totalTokens: number | null;
    } | null;
    durationMs?: number | null;
    route?: string;
    reasoningText?: string;
    attachmentOrigin?: string;
    // 工具轨迹（智能体循环每一步）与估算校准跳过标记：工具轮次
    // 的累计 input 远大于单次组装估算，拿它校准会把系数冲歪。
    toolTrace?: ToolStep[];
    skipCalibration?: boolean;
    // 幂等防重键（Hub 回复 hub:<channel>:<hubMsgId>）：同一回复
    // 并发同步只入库一次，重复调用直接返回已入库的那条。
    sourceKey?: string;
    executionId?: number | null;
    revision?: number | null;
    // 内部直连/Hub 已由派发行认领时传 true；公开中转写回必须带
    // executionId 定位到具体修订/尝试，旧任务不能冒充新执行。
    trustedDispatch?: boolean;
  },
): Promise<{
  accepted: boolean;
  executionId: number | null;
  messageId: number;
  sessionId: number;
  hostStatus: z.infer<typeof hostStatusSchema> | null;
  remainingTargetNames: string[];
  attachmentIds: number[];
}> {
  const db = ctx.db<typeof schema>();
  const members = await loadMembers(ctx);

  // The replied-to message's session is authoritative.
  let sessionId: number | null = null;
  let repliedTo: MessageRow | null = null;
  if (args.replyToMessageId) {
    const [target] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, args.replyToMessageId))
      .limit(1);
    if (!target) throw new Error("找不到要回复的那条消息，可能已被删除");
    repliedTo = target;
    sessionId = target.sessionId;
  }
  if (sessionId === null && args.sessionId !== null) {
    sessionId = (await loadSession(ctx, args.sessionId)).id;
  }
  if (sessionId === null) {
    const sessions = await ensureSessions(ctx);
    const [latest] = await db
      .select()
      .from(schema.sessions)
      .orderBy(desc(schema.sessions.updatedAt), desc(schema.sessions.id))
      .limit(1);
    sessionId = latest?.id ?? sessions[0]?.id ?? null;
  }
  if (sessionId === null) throw new Error("找不到要发送到的会话");

  // 同一来源回复已入库（并发同步撞车）：直接返回已有的，不重复
  // 发、不重复存附件、不重复触发链推进。
  const existingBySourceKey = async () => {
    if (!args.sourceKey) return null;
    const [existing] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.sourceKey, args.sourceKey))
      .limit(1);
    if (!existing) return null;
    if (existing.supersededAt !== null) {
      if ((args.sourceKey ?? "").startsWith("hub:")) {
        // Hub 每条消息的键唯一且不会被合法重试复用：真迟到行
        // 保留键，后续同步认出它就不再重复入库、重复发系统
        // 说明（旧版迟到行不占键，跟随同步每轮都再折一条）。
        const existingAttachments = await db
          .select({ id: schema.attachments.id })
          .from(schema.attachments)
          .where(eq(schema.attachments.messageId, existing.id));
        return {
          accepted: false,
          executionId: args.executionId ?? null,
          messageId: existing.id,
          sessionId: existing.sessionId ?? sessionId,
          hostStatus: repliedTo?.hostStatus ?? null,
          remainingTargetNames: [] as string[],
          attachmentIds: existingAttachments.map((row) => row.id),
        };
      }
      // 旧坏行：被拒的写回曾占用合法重试的幂等键（relay-exec:<id>）
      // 并被标 superseded。释放键后继续正常插入，否则老会话升级
      // 后带 executionId 重试仍被这条坏行挡住、永久 pending。
      await db
        .update(schema.messages)
        .set({ sourceKey: null })
        .where(eq(schema.messages.id, existing.id));
      return null;
    }
    const existingAttachments = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, existing.id));
    return {
      accepted: existing.supersededAt === null,
      executionId: args.executionId ?? null,
      messageId: existing.id,
      sessionId: existing.sessionId ?? sessionId,
      hostStatus: repliedTo?.hostStatus ?? null,
      remainingTargetNames: [] as string[],
      attachmentIds: existingAttachments.map((row) => row.id),
    };
  };
  const duplicateReply = await existingBySourceKey();
  if (duplicateReply) return duplicateReply;

  let execution: ExecutionRow | null = null;
  let lateReplyReason = "";
  if (repliedTo && repliedTo.senderType === "user") {
    const targeted = parseTargetIds(repliedTo.targetMemberIds).includes(seat.id);
    if (args.executionId) {
      const [row] = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.id, args.executionId)).limit(1);
      execution = row ?? null;
      if (!execution || execution.userMessageId !== repliedTo.id || execution.memberId !== seat.id || execution.revision !== (repliedTo.revision ?? 1)) {
        lateReplyReason = "这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。";
      } else if (execution.status === "replied") {
        // 同一轮多条（2026-12-20 实证：执行三号先发文字判断、
        // 再发关键帧附件、再答问题、再附件）：首条落地只结算
        // 等待，执行变 replied 不等于这一轮结束；同一 execution
        // 的后续消息（文字/附件/补充）是本轮正文，正常显示，
        // 不能折成旧版本。真迟到防护保留：已被新执行取代
        // （重新生成/重派后 latest 不是它）才折叠；编辑改题
        // 靠上面 revision 不符折叠；停止靠 cancelled 折叠。
        const latest = await latestExecution(ctx, repliedTo.id, seat.id);
        if (!latest || latest.id !== execution.id) {
          lateReplyReason = "这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。";
        }
      } else if (!["pending", "processing"].includes(execution.status)) {
        lateReplyReason = "这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。";
      }
    } else {
      execution = await latestExecution(ctx, repliedTo.id, seat.id);
      if (execution && execution.revision !== (repliedTo.revision ?? 1)) {
        lateReplyReason = "这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。";
      } else if (
        execution &&
        !["pending", "processing"].includes(execution.status) &&
        !(args.trustedDispatch && execution.status === "replied")
      ) {
        // trustedDispatch（Hub 派发已认领、旧派发行没绑
        // executionId）同理：latest 已 replied 是同轮后续，
        // 正常显示；公开中转写回不带 executionId 仍走下面
        // 的拒绝+带 id 重试纪律，不放行。
        lateReplyReason = "这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。";
      } else if (execution && targeted && !args.trustedDispatch) {
        lateReplyReason = `写回未带 executionId，无法确认它属于当前修订/尝试，未覆盖当前问题；请带 executionId: ${execution.id} 重试（内容原样，含 images，不要重新调用上游模型）。`;
      } else if (!execution && repliedTo.hostStatus === "cancelled") {
        lateReplyReason = "这条问题已停止等待，迟到回复未恢复等待状态。";
      }
    }
    if (args.revision != null && args.revision !== (repliedTo.revision ?? 1)) {
      lateReplyReason = "这条回复属于旧修订，未覆盖当前问题。";
    }
  }

  // 附件先校验再落回复：图片格式/大小不合格时整条拒绝，不出现
  // 「回复已入库但附件抛错、结算与链推进没跑」的半成品。
  for (const image of args.images ?? []) {
    const mimeType = image.mimeType || "image/png";
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mimeType)) {
      throw new Error(`生成的图片格式 ${mimeType} 不支持显示，请转成 png/jpg/webp 再发`);
    }
    if (image.dataBase64.length > 16_000_000) {
      throw new Error("生成的图片超过 12MB，没能同步进空间");
    }
  }
  for (const file of args.files ?? []) {
    const fileBytes =
      file.bytes?.length ?? Math.ceil((file.dataBase64.length * 3) / 4);
    if (fileBytes > 64 * 1024 * 1024) {
      throw new Error(`附件 ${file.filename} 超过 64MB，没能同步进空间`);
    }
  }

  // 回读请求：模型在回复末尾写 [[回读:#id]] 表示摘要不够、需要
  // 旧消息原文。标记从正文摘掉（不污染阅读），id 校验属于本会
  // 话后记进会话，下一轮组装自动补原文；系统提示如实告知用户。
  const recallRequested = [
    ...new Set(
      [...args.content.matchAll(/\[\[回读:#(\d+)\]\]/g)].map((match) =>
        Number(match[1]),
      ),
    ),
  ].slice(0, 5);
  let replyContent = args.content;
  let recallAccepted: number[] = [];
  if (!lateReplyReason && recallRequested.length > 0) {
    const valid = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.sessionId, sessionId),
          inArray(schema.messages.id, recallRequested),
          isNull(schema.messages.supersededAt),
        ),
      );
    recallAccepted = valid.map((row) => row.id);
    replyContent = args.content
      .replace(/\[\[回读:#\d+\]\]/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!replyContent) {
      replyContent = "（这条回复请求回读旧消息原文，下一轮会自动补入上下文。）";
    }
  }

  // Label the reply with the model actually used: the snapshot on the
  // replied-to message wins, else the seat's current selection.
  const snapshotModel = repliedTo
    ? parseTargetModels(repliedTo.targetModels)[String(seat.id)]
    : undefined;
  const replyModel = snapshotModel ?? selectedModelOf(seat);
  const replyLabel = modelOptionFor(seat, replyModel)?.label ?? "";
  let inserted: MessageRow | undefined;
  try {
    [inserted] = await db
      .insert(schema.messages)
      .values({
        sessionId,
        senderType: "member",
      memberId: seat.id,
      senderName: seat.name,
      senderModel: replyLabel,
      content: replyContent,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: args.replyToMessageId,
      usageInputTokens: args.usage?.inputTokens ?? null,
      usageOutputTokens: args.usage?.outputTokens ?? null,
      usageTotalTokens: args.usage?.totalTokens ?? null,
      durationMs: args.durationMs ?? null,
      route:
        args.route ??
        (seat.isHost ? "host" : isClaudeSeat(seat) ? "hub" : "relay"),
      reasoningText: (args.reasoningText ?? "").slice(0, 20000),
      roundKind: repliedTo?.roundKind ?? "",
        toolTrace:
          args.toolTrace && args.toolTrace.length > 0
            ? JSON.stringify(args.toolTrace.slice(0, 24)).slice(0, 20000)
            : "",
        // 被拒的写回只作审计留档，不占幂等键：键只能属于真正被
        // 接受的那条回复，否则带 executionId 的合法重试会被挡死。
        // 例外 hub:<channel>:<hubMsgId>：每条 Hub 消息键唯一、
        // 无合法重试复用，真迟到行保留键防跟随同步重复折叠入库。
        sourceKey:
          lateReplyReason && !(args.sourceKey ?? "").startsWith("hub:")
            ? null
            : (args.sourceKey ?? null),
        supersededAt: lateReplyReason ? new Date() : null,
      })
      .returning();
  } catch (error) {
    // 唯一索引撞车 = 另一个并发同步先入库了，返回那条。
    const raced = await existingBySourceKey();
    if (raced) return raced;
    throw error;
  }
  if (!inserted) throw new Error("回复没能存下来");

  if (recallAccepted.length > 0) {
    const sessionRow = await loadSession(ctx, sessionId);
    const merged = [
      ...new Set([...parseRecallIds(sessionRow.recallMessageIds), ...recallAccepted]),
    ].slice(-8); // 超上限保留最新，不静默丢新钉入
    await db
      .update(schema.sessions)
      .set({ recallMessageIds: JSON.stringify(merged), updatedAt: new Date() })
      .where(eq(schema.sessions.id, sessionId));
    await db.insert(schema.messages).values({
      sessionId,
      senderType: "system",
      memberId: seat.id,
      senderName: "系统",
      content: `${vendorName(seat)} 请求回读旧消息原文（${recallAccepted.map((id) => `#${id}`).join("、")}），下一条消息发送时会自动补进上下文。`,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: args.replyToMessageId,
    });
  }

  // 真实 usage 回校：用发送时该成员组装估算 vs API 实际输入。
  if (args.usage?.inputTokens && repliedTo && !args.skipCalibration) {
    const assembly = parseContextSnapshot(repliedTo.contextSnapshot).find(
      (entry) => entry.memberId === seat.id,
    );
    if (assembly) {
      await calibrateEstimate(
        ctx,
        seat,
        assembly.estimatedTokens,
        args.usage.inputTokens,
      ).catch(() => undefined);
    }
  }

  const attachmentIds: number[] = [];
  const attachmentFailures: string[] = [];
  for (const image of args.images ?? []) {
    const mimeType = image.mimeType || "image/png";
    const ext =
      mimeType === "image/jpeg"
        ? "jpg"
        : mimeType === "image/webp"
          ? "webp"
          : mimeType === "image/gif"
            ? "gif"
            : "png";
    try {
      attachmentIds.push(
        await storeReplyAttachment(ctx, {
          sessionId,
          messageId: inserted.id,
          dataBase64: image.dataBase64,
          filename:
            image.filename.trim() || `${seat.name}-${replyModel || "image"}.${ext}`,
          mimeType,
          origin: args.attachmentOrigin ?? "generated",
        }),
      );
    } catch (error) {
      attachmentFailures.push(
        error instanceof Error ? error.message : "图片没能存下来",
      );
    }
  }
  for (const file of args.files ?? []) {
    try {
      attachmentIds.push(
        await storeReplyAttachment(ctx, {
          sessionId,
          messageId: inserted.id,
          dataBase64: file.dataBase64,
          bytes: file.bytes,
          filename: file.filename,
          mimeType: file.mimeType,
          origin: args.attachmentOrigin ?? "hub",
        }),
      );
    } catch (error) {
      attachmentFailures.push(
        `${file.filename}（${error instanceof Error ? error.message : "保存失败"}）`,
      );
    }
  }
  if (attachmentFailures.length > 0) {
    await db.insert(schema.messages).values({
      sessionId,
      senderType: "system",
      memberId: seat.id,
      senderName: "系统",
      content: `${vendorName(seat)} 回复里的部分附件没能存进空间：${attachmentFailures.join("、")}。回复正文不受影响。`,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: args.replyToMessageId,
    }).catch(() => undefined);
  }

  if (lateReplyReason) {
    await db.insert(schema.messages).values({
      sessionId, senderType: "system", memberId: seat.id, senderName: "系统",
      content: lateReplyReason, targetMemberIds: "[]", hostStatus: null,
      replyToId: args.replyToMessageId,
    }).catch(() => undefined);
    await touchSession(ctx, sessionId);
    ctx.invalidateQueries();
    return {
      accepted: false, executionId: execution?.id ?? args.executionId ?? null,
      messageId: inserted.id, sessionId, hostStatus: repliedTo?.hostStatus ?? null,
      remainingTargetNames: [], attachmentIds,
    };
  }
  if (execution) {
    await settleExecution(ctx, execution.id, "replied", {
      replyMessageId: inserted.id,
      actualInputTokens: args.usage?.inputTokens ?? null,
      actualOutputTokens: args.usage?.outputTokens ?? null,
      actualTotalTokens: args.usage?.totalTokens ?? ((args.usage?.inputTokens ?? 0) + (args.usage?.outputTokens ?? 0) || null),
    });
  } else if (repliedTo && repliedTo.senderType === "user" && parseTargetIds(repliedTo.targetMemberIds).includes(seat.id)) {
    const created = await createExecutions(ctx, { message: repliedTo, members: [seat], route: args.route ?? "relay" });
    const row = created.get(seat.id);
    if (row) await settleExecution(ctx, row.id, "replied", { replyMessageId: inserted.id });
    execution = row ?? null;
  }
  let hostStatus: z.infer<typeof hostStatusSchema> | null = null;
  let remainingTargetNames: string[] = [];
  if (repliedTo && repliedTo.hostStatus) {
    const targetIds = parseTargetIds(repliedTo.targetMemberIds);
    const expectedById = new Map<number, MemberRow>();
    for (const id of targetIds) {
      const resolved = resolveMember(members, id);
      if (resolved && isReachableSeat(resolved)) {
        expectedById.set(resolved.id, resolved);
      }
    }
    const expected = [...expectedById.values()];
    const replies = await db
      .select({ memberId: schema.messages.memberId })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.replyToId, repliedTo.id),
          eq(schema.messages.senderType, "member"),
          isNull(schema.messages.supersededAt),
        ),
      );
    const repliedIds = new Set(
      replies
        .map((reply) => reply.memberId)
        .filter((id): id is number => id !== null),
    );
    // 已终态失败/取消的派发目标不再参与结算等待（超窗未派发、
    // Hub 找不到成员等在 performSend 已移出 targetMemberIds；
    // 这里再兜底直连/Hub 终态，避免队列永久 processing）。
    // 终态只看每位成员最新一条派发行：旧失败之后已有新重试
    // 在途时不能提前结算（hostStatus 误报 replied、排队插队）。
    const terminalIds = new Set<number>();
    const directRows = await db
      .select()
      .from(schema.directDispatches)
      .where(eq(schema.directDispatches.userMessageId, repliedTo.id));
    const latestDirect = new Map<number, (typeof directRows)[number]>();
    for (const row of directRows) {
      const prev = latestDirect.get(row.memberId);
      if (!prev || row.id > prev.id) latestDirect.set(row.memberId, row);
    }
    for (const row of latestDirect.values()) {
      if (row.status === "failed" || row.status === "cancelled") {
        terminalIds.add(row.memberId);
      }
    }
    const hubRows = await db
      .select()
      .from(schema.hubDispatches)
      .where(eq(schema.hubDispatches.userMessageId, repliedTo.id));
    const latestHub = new Map<number, (typeof hubRows)[number]>();
    for (const row of hubRows) {
      const prev = latestHub.get(row.memberId);
      if (!prev || row.id > prev.id) latestHub.set(row.memberId, row);
    }
    for (const row of latestHub.values()) {
      if (row.status === "failed") terminalIds.add(row.memberId);
    }
    const executionRows = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.userMessageId, repliedTo.id));
    const latestExecutionByMember = new Map<number, ExecutionRow>();
    for (const row of executionRows) {
      const prev = latestExecutionByMember.get(row.memberId);
      if (!prev || row.id > prev.id) latestExecutionByMember.set(row.memberId, row);
    }
    for (const row of latestExecutionByMember.values()) {
      if (["failed", "cancelled", "superseded"].includes(row.status) && row.revision === (repliedTo.revision ?? 1)) terminalIds.add(row.memberId);
    }
    const remaining = expected.filter(
      (member) => !repliedIds.has(member.id) && !terminalIds.has(member.id),
    );
    remainingTargetNames = remaining.map((member) => member.name);
    hostStatus = remaining.length > 0 ? "processing" : repliedIds.size > 0 ? "replied" : [...latestExecutionByMember.values()].some((row) => row.status === "cancelled") ? "cancelled" : "failed";
    await db
      .update(schema.messages)
      .set({ hostStatus })
      .where(eq(schema.messages.id, repliedTo.id));
  }
  await touchSession(ctx, sessionId);
  ctx.invalidateQueries();
  // 流水线：这条回复若是某一步的成果，立刻自动发下一步
  // （上一步全文+图片随下一步一起去）；推进失败不影响回复本身，
  // 下一次同步会重试。
  await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
  await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
  return {
    accepted: true, executionId: execution?.id ?? null,
    messageId: inserted.id,
    sessionId,
    hostStatus,
    remainingTargetNames,
    attachmentIds,
  };
}

// ---- Hub 直连 ----
// When the Hub connection is configured, Muse seats are reached
// directly: the space posts into a Hub channel with @handle mentions
// (or the member's DM channel for 1v1 sessions) and polls the channel
// for that agent's real reply. The manager agent is only still woken
// for connected external models (DeepSeek), whose API key lives in the
// secure connector, and as a fallback when Hub direct is not set up.

async function hubStatus(ctx: Ctx): Promise<z.infer<typeof hubStatusSchema>> {
  const config = await loadHubConfig(ctx);
  return {
    configured: hubConfigured(config),
    baseUrl: config?.baseUrl || HUB_DEFAULT_BASE_URL,
    username: config?.username || "admin",
    lastOkAt: config?.lastOkAt ? config.lastOkAt.toISOString() : null,
    lastError: config?.lastError ?? null,
    lastSyncAt: config?.lastSyncAt ? config.lastSyncAt.toISOString() : null,
  };
}

// Hub agent identity helpers. A Hub agent's display_name is mutable:
// a freshly added account first appeared as "admin" (auth_expired),
// then was renamed to its real account name (liangzai0501) — keying
// seats on display_name alone minted a bogus 执行三号 for "admin" and
// then a duplicate 执行四号 for the renamed agent. Matching therefore
// goes by the recorded hub_agent_id first, then account/display name,
// and an agent whose account candidate is the Hub admin username
// never gets a seat.
function hubAgentIdentities(agent: HubAgent): string[] {
  return [agent.display_name, agent.handle]
    .map((value) => (value ?? "").trim().toLowerCase())
    .filter(Boolean);
}

function hubAgentAccountName(agent: HubAgent): string {
  const display = (agent.display_name ?? "").trim();
  return /^[\w.-]+$/.test(display) ? display : (agent.handle ?? "").trim();
}

function isHubAdminAgent(agent: HubAgent, adminUsername: string): boolean {
  const candidate = hubAgentAccountName(agent).toLowerCase();
  return (
    candidate === "admin" ||
    candidate === adminUsername.trim().toLowerCase()
  );
}

function matchSeatForAgent(
  members: MemberRow[],
  agent: HubAgent,
): MemberRow | undefined {
  const byId = members.find(
    (row) => isClaudeSeat(row) && !row.hidden && row.hubAgentId === agent.id,
  );
  if (byId) return byId;
  const identities = hubAgentIdentities(agent);
  return members.find(
    (row) =>
      isClaudeSeat(row) &&
      !row.hidden &&
      row.accountName !== null &&
      identities.includes(row.accountName.toLowerCase()),
  );
}

// Match a space Muse seat to its Hub agent: recorded agent id first
// (rename-proof), then account/display name.
function hubAgentForMember(
  agents: HubAgent[],
  member: MemberRow,
): HubAgent | undefined {
  if (member.hubAgentId !== null) {
    const byId = agents.find((agent) => agent.id === member.hubAgentId);
    if (byId) return byId;
  }
  const account = (member.accountName ?? "").toLowerCase();
  if (!account) return undefined;
  return agents.find((agent) => hubAgentIdentities(agent).includes(account));
}

function hubAgentStatusLabel(status: string): string {
  switch (status) {
    case "idle":
      return "空闲在线";
    case "running":
    case "busy":
    case "working":
      return "执行中";
    case "offline":
      return "离线";
    case "auth_expired":
      return "登录已过期";
    case "waiting_approval":
      return "等审批";
    default:
      return status || "未知";
  }
}

// Post a user message straight into the Hub for the called Muse seats
// and record one dispatch row per seat for reply polling. Each seat
// gets its own message carrying its assembled context (pinned +
// summary + recent originals + quote + attachments + question
// verbatim — the same context management as external APIs, trimmed
// only to Hub's per-message length limit with the trim labelled).
// Group sessions use the #general channel with an @handle mention; a
// 1v1 session uses that member's DM channel. A seat whose #general
// conversation last failed generation is routed via its DM channel
// instead (see dmStickyMemberIds below) — the reply still lands in
// the originating session either way.
// 图片字节 sha256（文件交付校验：成员下载落工作区后核对，
// 不一致就不是原图，必须报告卡点而不是按描述复刻）。
async function sha256HexOfBase64(dataBase64: string): Promise<string> {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 任务是否明确需要原图文件本体（以原图生图/改图/视频参考、
// 下载原图落工作区等）。普通看图聊天不触发强指令下载，只在
// 派发末尾附 hubctl 取文件命令供成员自取；明确需要文件本体
// 时才要求先下载校验再开工。2026-12-20 前带图派发一律唤醒
// 总管找下载渠道，曾自选第三方无密码分享——该自动化已删除，
// 文件只经 Hub agent-bridge 端到端交付，永不经第三方。
export function needsImageFileBody(content: string): boolean {
  const text = content ?? "";
  return /(原图|参考图|以图|图生图|改图|生图|生成[^，。；\n]{0,12}(图片|图|视频)|做[^，。；\n]{0,8}视频|视频[^，。；\n]{0,8}(参考|生成)|下载[^，。；\n]{0,8}(原图|图片|文件|附件)|文件本体|落[^，。；\n]{0,6}工作区|your_files|hubctl|sha256|关键帧[^，。；\n]{0,8}(生成|参考))/.test(
    text,
  );
}

async function dispatchToHub(
  ctx: Ctx,
  args: {
    userMessageId: number;
    session: SessionRow;
    seats: MemberRow[];
    // 当前问题原文：判定任务是否明确需要原图文件本体。
    currentContent?: string;
    // Per-seat assembled context (same context management as external
    // APIs): pinned + summary + recent originals + quote + attachments
    // + the current question verbatim. Each seat gets its own Hub
    // message so member-scope context and trimming stay per-seat.
    assemblies: Map<number, Assembly>;
    // 流水线步骤防重引用：派发前先落占位行认领
    // (chainStepId, chainAttempt, memberId) 唯一键，认领失败
    // 说明同一次尝试已被并发推进派发过，直接跳过不重复发 Hub。
    chainStepId?: number;
    chainAttempt?: number;
    // 发送同步段预先落的认领行（memberId -> hubDispatches.id）：
    // sendMessage 落库+建派发记录就返回、派发后台跑，预认领行
    // 让重新发送/停止/结算在派发完成前就有据、防重复派发。
    preclaimIds?: Map<number, number>;
    executionIds?: Map<number, number>;
    messageRevision?: number;
    // 上下文组装完成时刻（延迟分步时间戳 assembled_at）；
    // 调用方没给就以进入派发为准。
    assembledAt?: Date;
  },
): Promise<{
  dispatched: MemberRow[];
  missing: MemberRow[];
  // 派发前已被用户停止等待的座位：不发、不算失败、不另发说明。
  stopped: MemberRow[];
  // 图片文件交付结果：delivered=已上传 Hub 媒体、随派发附到
  // 成员频道并下发 hubctl fetch 命令+sha256 的张数；
  // failed=取图/上传失败没交付的张数。
  imageDelivery: { delivered: number; failed: number };
  imageFiles: {
    attachmentId: number;
    filename: string;
    sizeBytes: number;
    sha256: string;
    fileId: string;
  }[];
  // 逐座位派发失败（POST 失败/结果未知）：其他座位照常派发，
  // 调用方据此如实说明谁没发出去，不把已派发的也误报失败、
  // 不把失败座位再塞进总管中转重复派活。
  failed: { member: MemberRow; error: string }[];
}> {
  const db = ctx.db<typeof schema>();
  const assembledAt = args.assembledAt ?? new Date();
  // 图片本体随 Hub 消息附件发送：把组装上下文里的图片（最近 4 张）
  // 上传到 Hub 媒体库，派发消息带 attachment_ids，执行号直接看图，
  // 不再只有文件名。上传失败的图片在派发文本里如实标注没送达。
  const imageAttachmentsById = new Map<number, AttachmentInfo>();
  for (const assembly of args.assemblies.values()) {
    for (const attachment of assembly.attachments) {
      if (attachment.kind === "image") {
        imageAttachmentsById.set(attachment.id, attachment);
      }
    }
  }
  const recentImages = [...imageAttachmentsById.values()]
    .sort((a, b) => a.id - b.id)
    .slice(-4);
  const hubFileIdByAttachmentId = new Map<number, string>();
  // 文件交付信息（端到端，2026-12-20）：图片上传 Hub 媒体库后
  // 随派发消息 attachment_ids 附到成员所在频道，派发文本写明
  // file_id+大小+sha256 与 hubctl fetch 命令；成员凭自己的
  // scoped 凭证经 Hub agent-bridge 下载原图落
  // workspace/your_files/ 并校验后以原图为参考。全程只经
  // 空间/Hub/成员工作区，不经任何第三方文件托管、不生成
  // 无密码分享链接（旧的「唤醒总管找下载渠道」自动化已删）。
  const fileBodyNeeded = needsImageFileBody(args.currentContent ?? "");
  const fileDeliveryByAttachmentId = new Map<
    number,
    { filename: string; sizeBytes: number; sha256: string; fileId: string }
  >();
  // 派发瘦身（2026-12-20 实测派发中位 6.0s）：成员列表（30 秒
  // 缓存）、图片上传、Hub 配置三件互不依赖的事并行跑，不再串行
  // 叠网络往返。座位在缓存列表里找不到时强制刷新一次再匹配，
  // 新成员入座/改名不被缓存挡住；刷新后仍找不到才算 missing。
  const uploadImages = async (): Promise<Date> => {
    await Promise.all(
      recentImages.map(async (attachment) => {
        try {
          const image = await fetchAttachmentImage(ctx, attachment);
          if (!image) return;
          const [fileId, sha256] = await Promise.all([
            uploadHubMedia(ctx, {
              filename: attachment.filename,
              mimeType: image.mimeType,
              // blob 引用上传：>2MB 图片 base64 载荷会撞特权
              // 传输层上限 ECONNRESET（2026-12-20 实证）。
              blobRef: {
                spaceDir: ctx.spaceDir,
                blobKey: attachment.blobKey,
                expectedSize: attachment.sizeBytes,
                expectedMtimeMs: attachment.createdAt
                  ? Date.parse(attachment.createdAt) || 0
                  : 0,
              },
            }),
            sha256HexOfBase64(image.dataBase64),
          ]);
          hubFileIdByAttachmentId.set(attachment.id, fileId);
          fileDeliveryByAttachmentId.set(attachment.id, {
            filename: attachment.filename,
            sizeBytes: attachment.sizeBytes,
            sha256,
            fileId,
          });
        } catch {
          // 单张上传失败不挡派发；文本与会话提示里如实标注没交付。
        }
      }),
    );
    return new Date();
  };
  let [agents, uploadDoneAt, hubConfig] = await Promise.all([
    listHubAgentsCached(ctx),
    uploadImages(),
    loadHubConfig(ctx),
  ]);
  const matchSeats = (list: HubAgent[]) => {
    const matchedNow: { member: MemberRow; agent: HubAgent }[] = [];
    const missingNow: MemberRow[] = [];
    for (const seat of args.seats) {
      const agent = hubAgentForMember(list, seat);
      if (agent) matchedNow.push({ member: seat, agent });
      else missingNow.push(seat);
    }
    return { matchedNow, missingNow };
  };
  let { matchedNow: matched, missingNow: missing } = matchSeats(agents);
  if (missing.length > 0) {
    agents = await listHubAgentsCached(ctx, 0);
    ({ matchedNow: matched, missingNow: missing } = matchSeats(agents));
  }
  // Hub 里找不到对应成员的座位也落一条失败派发行留痕：
  // 结算/状态文案/对账都有据，不让它在等待集合里无声卡死，
  // 重新发送时 outstanding 仍包含它可补发。
  await Promise.all(
    missing.map(async (seat) => {
      const preclaimId = args.preclaimIds?.get(seat.id);
      if (preclaimId) {
        await db
          .update(schema.hubDispatches)
          .set({
            status: "failed",
            error: "Hub 里没找到对应成员",
            assembledAt,
            uploadDoneAt,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.hubDispatches.id, preclaimId),
              eq(schema.hubDispatches.status, "processing"),
            ),
          )
          .catch(() => undefined);
        return;
      }
      await db
        .insert(schema.hubDispatches)
        .values({
          userMessageId: args.userMessageId,
          sessionId: args.session.id,
          memberId: seat.id,
          hubAgentId: 0,
          hubChannelId: 0,
          hubMessageId: 0,
          status: "failed",
          error: "Hub 里没找到对应成员",
          executionId: args.executionIds?.get(seat.id) ?? null,
          messageRevision: args.messageRevision ?? 1,
          chainStepId: args.chainStepId ?? null,
          chainAttempt: args.chainAttempt ?? null,
          assembledAt,
          uploadDoneAt,
        })
        .catch(() => undefined);
    }),
  );
  if (matched.length === 0) return { dispatched: [], missing, stopped: [], failed: [], imageDelivery: { delivered: 0, failed: 0 }, imageFiles: [] };
  // Hub 服务端 PUBLIC_BASE_URL 未设公网地址时，hubctl 配置里
  // 的 hub_url 是 localhost:8910，成员 VM 连不上（2026-12-20
  // 执行三号实测 Connection refused）。派发文本带上空间保存
  // 的 Hub 公网地址，成员先把 config.json 的 hub_url 改成它
  // 再 fetch（token 不变、不外泄）；根治是 Hub 服务器 .env
  // 设 PUBLIC_BASE_URL=<公网地址> 后重启并 hubctl-repair。
  const hubBaseUrlForFiles = (hubConfig?.baseUrl ?? "").replace(/\/+$/, "");
  const omittedImages =
    imageAttachmentsById.size - hubFileIdByAttachmentId.size;
  const directSession = args.session.directMemberId !== null;
  // 明确需要文件本体时确认 hubctl 已装（正向缓存 10 分钟，普通
  // 看图聊天不查、不触发转交），与会话频道确认并行；检查失败
  // 不挡派发，派发文本里如实标注。
  const hubctlByAgentId = new Map<
    number,
    { installed: boolean; repaired: boolean; error: string }
  >();
  const checkHubctl = async (): Promise<void> => {
    if (!fileBodyNeeded || fileDeliveryByAttachmentId.size === 0) return;
    await Promise.all(
      matched.map(async ({ agent }) => {
        hubctlByAgentId.set(
          agent.id,
          await ensureHubctlInstalled(ctx, agent.id),
        );
      }),
    );
  };
  // 空间会话 ↔ Hub 频道一一对应：群聊会话派发走该会话专属的
  // Hub 频道（首次派发时创建并把成员加进去），成员在该频道有
  // 独立 side-chat 上下文；1v1 会话走成员 DM。频道创建失败
  // （旧版 Hub 等）才回退 #general/DM 老路径。
  const [, sessionChannelId] = await Promise.all([
    checkHubctl(),
    directSession
      ? Promise.resolve(null)
      : ensureSessionChannel(
          ctx,
          args.session,
          matched.map(({ agent }) => agent.id),
        ).catch(() => null),
  ]);
  let generalChannelId: number | null = null;
  // 群聊派发默认走 #general，但某位成员在 #general 一旦生成
  // 失败（Hub 当场 MuseDirectError），后续派发改走他的 DM
  // 单聊频道（粘性，回复仍绑派发拉回原会话）。但 2026-12-19
  // 晚实证：改道 DM 后带着同样约 12.1k 字组装全文照样连续
  // 失败——两个频道共用该成员同一个底层会话记忆（他能在单聊
  // 里引用群聊讨论结论），会话累积了历次派发全文已过载，换
  // 频道不换会话。真正的降级是阶梯精简派发（hubDispatchLevels /
  // assembleHubContext 的 slim：摘要节选 + 最近节选 + 当前问
  // 题，约 3.6k 字）；改道保留是因为 #general 还会累积其他成
  // 员的派发噪音。不是账号封禁（单聊短消息与主动推送正常）。
  const dmStickyMemberIds = new Set<number>();
  if (sessionChannelId === null && !(directSession && matched.length === 1)) {
    generalChannelId = hubConfig?.generalChannelId ?? null;
    if (generalChannelId !== null) {
      const generalId = generalChannelId;
      await Promise.all(
        matched.map(async ({ member }) => {
          const recent = await db
            .select({
              status: schema.hubDispatches.status,
              error: schema.hubDispatches.error,
            })
            .from(schema.hubDispatches)
            .where(
              and(
                eq(schema.hubDispatches.memberId, member.id),
                eq(schema.hubDispatches.hubChannelId, generalId),
              ),
            )
            .orderBy(desc(schema.hubDispatches.id))
            .limit(10);
          // 只看最近一次有结论的派发：成功或生成失败；用户停止
          // 等待/重新发送这类无结论行跳过，不掩盖之前的失败。
          const decisive = recent.find(
            (row) =>
              row.status === "done" ||
              (row.status === "failed" &&
                (row.error ?? "").startsWith("Hub 回复失败")),
          );
          if (decisive && decisive.status === "failed") {
            dmStickyMemberIds.add(member.id);
          }
        }),
      );
    }
  }
  const dispatched: MemberRow[] = [];
  const failed: { member: MemberRow; error: string }[] = [];
  const stopped: MemberRow[] = [];
  // 多位 Muse 座位并行派发：一位 Hub POST 慢不拖住其他座位
  // （混派时外部座位更不能被 Hub 串行拖住，见 performSend 后台化）。
  await Promise.all(matched.map(async ({ member, agent }) => {
    let channelId: number;
    // 频道 id 来自本地缓存（会话映射/DM 缓存）时，POST 明确
    // 404 说明频道已被删：清缓存重开重试一次，不留失败给用户。
    let channelFromCache = false;
    const useDmChannel =
      (directSession && matched.length === 1) ||
      dmStickyMemberIds.has(member.id);
    try {
      if (sessionChannelId !== null) {
        channelId = sessionChannelId;
        channelFromCache = true;
      } else if (useDmChannel) {
        const cachedDm = await loadDmChannelId(ctx, agent.id);
        if (cachedDm !== null) {
          channelId = cachedDm;
          channelFromCache = true;
        } else {
          channelId = await openDmChannelId(ctx, agent.id);
        }
      } else {
        generalChannelId ??= await ensureGeneralChannelId(ctx);
        channelId = generalChannelId;
      }
    } catch (error) {
      // 一位座位频道打不开不连累其他座位：记失败、继续派其余。
      failed.push({
        member,
        error: error instanceof Error ? error.message : "Hub 频道打不开",
      });
      return;
    }
    const assembly = args.assemblies.get(member.id);
    const placeholder = `@${member.accountName ?? member.name}`;
    const attachmentIds = (assembly?.attachments ?? [])
      .filter((attachment) => attachment.kind === "image")
      .map((attachment) => hubFileIdByAttachmentId.get(attachment.id))
      .filter((fileId): fileId is string => Boolean(fileId))
      .slice(0, 6);
    const deliveredFiles = (assembly?.attachments ?? [])
      .map((attachment) => fileDeliveryByAttachmentId.get(attachment.id))
      .filter((file): file is NonNullable<typeof file> => Boolean(file));
    const hubctlState = hubctlByAgentId.get(agent.id);
    const shellQuote = (value: string) =>
      `'${value.replace(/'/g, `'\\''`)}'`;
    const fetchLines = deliveredFiles
      .map(
        (file) =>
          `\n- ${file.filename}（${file.sizeBytes} 字节，sha256 ${file.sha256}，file_id ${file.fileId}）：在 workspace 目录运行 python3 ~/your_files/.hub/hubctl.py fetch（若不在该处，试 workspace/your_files/.hub/hubctl.py） ${file.fileId} ${shellQuote(`your_files/${file.filename}`)}，再运行 sha256sum ${shellQuote(`your_files/${file.filename}`)} 校验与此处一致，一致才算拿到原图。`,
      )
      .join("");
    const imageNote =
      imageAttachmentsById.size > 0
        ? attachmentIds.length > 0 && deliveredFiles.length > 0
          ? fileBodyNeeded
            ? `\n\n「图片文件交付 · 端到端」上下文里有 ${deliveredFiles.length} 张图片，原图已作为附件附到你所在的 Hub 频道（附件可能只显示占位框，你未必能直接看到、工作区里也没有原图文件——不要假装看过）。这项任务需要原图文件本体：先用你 VM 里的 hubctl 把原图取到工作区并校验，再开工：${fetchLines}\n若 fetch 报 Connection refused：检查与 hubctl.py 同目录 config.json 的 hub_url，若是 localhost/127.0.0.1，把它改成 ${hubBaseUrlForFiles}（Hub 公网地址，token 不要改、不要外泄）再重跑 fetch。\n任务需要以图为参考生成（生图/视频/改图）时必须以落盘的这个文件为唯一参考。${hubctlState && !hubctlState.installed ? `注意：派发前检查 hubctl 未就绪（${hubctlState.error || "状态未知"}），fetch 可能失败；` : ""}下载失败或校验不一致就明确报告卡点（把报错原文发回圆桌），禁止按画面描述复刻冒充原图，禁止把文件上传到任何第三方文件托管或生成无密码分享链接。${omittedImages > 0 ? `另有 ${omittedImages} 张图片没能随附（取图/上传失败或超过单次上限），那些图你看不到也拿不到文件，不要假装看过。` : ""}`
            : `\n\n「图片文件交付 · 端到端」上下文里有 ${deliveredFiles.length} 张图片，原图已作为附件附到你所在的 Hub 频道（附件可能只显示占位框，你未必能直接看到、工作区里也没有原图文件——不要假装看过）。普通看图/评价先看附件；看不到或需要看清时，用你 VM 里的 hubctl 自取原图文件再回答：${fetchLines}\n若 fetch 报 Connection refused：检查与 hubctl.py 同目录 config.json 的 hub_url，若是 localhost/127.0.0.1，把它改成 ${hubBaseUrlForFiles}（Hub 公网地址，token 不要改、不要外泄）再重跑 fetch。\n取不到文件就明确说明没看到原图，不要按文件名或描述猜测画面；禁止把文件上传到任何第三方文件托管或生成无密码分享链接。${omittedImages > 0 ? `另有 ${omittedImages} 张图片没能随附（取图/上传失败或超过单次上限），那些图你看不到也拿不到文件，不要假装看过。` : ""}`
          : `\n\n「图片文件交付」上下文里有 ${imageAttachmentsById.size} 张图片，这次没能把原图附到 Hub 频道（取图/上传失败）：你看不到这些图、工作区里也没有原图文件。需要文件本体时明确报告文件没到、等 Wang 在 Muse 对话里直接把原图发给你，不要假装看过，也不要根据文件名或描述复刻冒充原图；禁止把文件上传到任何第三方文件托管或生成无密码分享链接。`
        : "";
    // 先落 claim 行再 POST：(userMessageId, memberId) 活跃唯一
    // 索引 + 链 attempt 唯一键保证并发派发只有一个能发进 Hub；
    // POST 成功但响应/落库失败时 claim 行留痕，不会无痕重派。
    let claimRowId: number;
    const preclaimId = args.preclaimIds?.get(member.id);
    if (preclaimId) {
      // 复用发送同步段的预认领行：先核实它仍在 processing
      // （用户已停止等待则行已标 failed，此时绝不发进 Hub）。
      const [preclaim] = await db
        .select({
          status: schema.hubDispatches.status,
          hubMessageId: schema.hubDispatches.hubMessageId,
        })
        .from(schema.hubDispatches)
        .where(eq(schema.hubDispatches.id, preclaimId))
        .limit(1)
        .catch(() => [undefined]);
      if (!preclaim || preclaim.status !== "processing" || preclaim.hubMessageId !== 0) {
        stopped.push(member);
        return;
      }
      await db
        .update(schema.hubDispatches)
        .set({ hubAgentId: agent.id, hubChannelId: channelId, assembledAt, uploadDoneAt, updatedAt: new Date() })
        .where(
          and(
            eq(schema.hubDispatches.id, preclaimId),
            eq(schema.hubDispatches.status, "processing"),
          ),
        );
      claimRowId = preclaimId;
    } else try {
      const [claim] = await db
        .insert(schema.hubDispatches)
        .values({
          userMessageId: args.userMessageId,
          sessionId: args.session.id,
          memberId: member.id,
          hubAgentId: agent.id,
          hubChannelId: channelId,
          hubMessageId: 0,
          status: "processing",
          executionId: args.executionIds?.get(member.id) ?? null,
          messageRevision: args.messageRevision ?? 1,
          chainStepId: args.chainStepId ?? null,
          chainAttempt: args.chainAttempt ?? null,
          assembledAt,
          uploadDoneAt,
        })
        .returning({ id: schema.hubDispatches.id });
      if (!claim) throw new Error("Hub 派发认领失败");
      claimRowId = claim.id;
    } catch (claimError) {
      // 认领撞车才算已派发：核实确有活跃派发行（并发发送/
      // 重试的另一路正在派），不重复发 Hub。核实不到说明是
      // 真落库失败，如实记失败，不假装已派发干等。
      const [active] = await db
        .select({ id: schema.hubDispatches.id })
        .from(schema.hubDispatches)
        .where(
          and(
            eq(schema.hubDispatches.userMessageId, args.userMessageId),
            eq(schema.hubDispatches.memberId, member.id),
            inArray(schema.hubDispatches.status, ["pending", "processing"]),
          ),
        )
        .limit(1)
        .catch(() => [undefined]);
      if (active) {
        dispatched.push(member);
      } else {
        failed.push({
          member,
          error:
            claimError instanceof Error
              ? claimError.message
              : "Hub 派发认领失败",
        });
      }
      return;
    }
    let content =
      (assembly
        ? assembly.assembledText.replace(placeholder, `@${agent.handle}`) +
          imageNote
        : `@${agent.handle}${imageNote}`) +
      `\n\n（空间派发标记 RT-DISPATCH-${claimRowId}，回复时不用提这个标记。）`;
    // Hub 按 @handle 路由触发成员：组装文本的历史原文/上一步
    // 成果里若出现其他成员的 @handle、@显示名或 @all（成员
    // 回复里写的、或用户旧消息里叫过别人的），不能顺带把他们
    // 也触发派活——这条只派给目标成员。在 @ 后插零宽空格
    // 中和触发，文字内容与可读性不变；目标成员自己的路由
    // @handle 在开头，不受影响。
    const neutralize = (text: string, token: string): string => {
      if (!token) return text;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return text.replace(
        new RegExp(`@${escaped}(?![\\w.-])`, "gi"),
        `@\u200b${token}`,
      );
    };
    content = neutralize(content, "all");
    content = neutralize(content, "everyone");
    for (const other of agents) {
      if (other.id === agent.id) continue;
      content = neutralize(content, other.handle);
      const display = (other.display_name ?? "").trim();
      if (display && display.toLowerCase() !== other.handle.toLowerCase()) {
        content = neutralize(content, display);
      }
    }
    let created: HubMessage & { triggered_agent_ids?: number[] };
    let postStartedAt = new Date();
    const postToChannel = (targetChannelId: number) =>
      hubCall<HubMessage & { triggered_agent_ids?: number[] }>(
        ctx,
        `/api/channels/${targetChannelId}/messages`,
        {
          method: "POST",
          body: {
            content,
            ...(attachmentIds.length > 0
              ? { attachment_ids: attachmentIds }
              : {}),
          },
        },
        "向 Hub 发送消息",
      );
    try {
      try {
        created = await postToChannel(channelId);
      } catch (postError) {
        // 缓存频道已被删（明确 404、Hub 没处理这条）：清缓存、
        // 重开频道重试一次。结果未知（5xx/网络）绝不重发，
        // 防重复派活的底线不变。
        const staleCache =
          channelFromCache &&
          postError instanceof HubError &&
          postError.status === 404 &&
          !postError.ambiguous;
        if (!staleCache) throw postError;
        if (useDmChannel && sessionChannelId === null) {
          await clearDmChannelId(ctx, agent.id);
          channelId = await openDmChannelId(ctx, agent.id);
        } else {
          await db
            .delete(schema.appMeta)
            .where(
              eq(schema.appMeta.key, `hub-session-channel:${args.session.id}`),
            )
            .catch(() => undefined);
          channelId = await ensureSessionChannel(ctx, args.session, [agent.id]);
        }
        await db
          .update(schema.hubDispatches)
          .set({ hubChannelId: channelId, updatedAt: new Date() })
          .where(eq(schema.hubDispatches.id, claimRowId))
          .catch(() => undefined);
        postStartedAt = new Date();
        created = await postToChannel(channelId);
      }
    } catch (error) {
      // POST 结果未知（可能已发进 Hub 但响应丢了）：claim 行标
      // 失败留痕而不是删除，自动路径不会重派；用户手动重试时
      // 才新建派发，避免无痕重复派活。
      await db
        .update(schema.hubDispatches)
        .set({
          status: "failed",
          error: "Hub 发送结果未知（可能已送达），未自动重派",
          postStartedAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.hubDispatches.id, claimRowId),
            eq(schema.hubDispatches.status, "processing"),
            eq(schema.hubDispatches.hubMessageId, 0),
          ),
        );
      failed.push({
        member,
        error: error instanceof Error ? error.message : "向 Hub 发送失败",
      });
      return;
    }
    // 先记 Hub 消息 id（哪怕用户在 POST 期间点了停止、行已
    // 被标失败，也要留绑定供入站预留/对账），再条件转 pending。
    await db
      .update(schema.hubDispatches)
      .set({ hubMessageId: created.id, sentAt: new Date(), postStartedAt, updatedAt: new Date() })
      .where(eq(schema.hubDispatches.id, claimRowId))
      .catch(() => undefined);
    await db
      .update(schema.hubDispatches)
      .set({
        status: "pending",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.hubDispatches.id, claimRowId),
          eq(schema.hubDispatches.status, "processing"),
        ),
      );
    // 增量水位推进：这次派发（精简背景或增量）真发进了 Hub，
    // 该成员已收到本会话截至当前问题的内容，下次同会话只发
    // 新增。阶梯降级（精简/仅问题）组装 hubDispatchMode 为空，
    // 不推进——没发全的内容不能算已送达。
    // 身份文档完整版真发进了 Hub 才记已送达：之后同会话增量
    // 派发不重复，文档改过哈希不一致时自动补发。
    if (assembly?.identityDocMode === "full" && assembly.identityDocHash) {
      await markIdentityDocSent(
        ctx,
        member.id,
        args.session.id,
        assembly.identityDocHash,
      );
    }
    if (assembly?.hubDispatchMode) {
      await advanceHubWatermark(ctx, {
        memberId: member.id,
        session: args.session,
        userMessageId: args.userMessageId,
        globalContext: assembly.globalContext,
        channelId,
      });
    }
    dispatched.push(member);
  }));
  return {
    dispatched,
    missing,
    stopped,
    failed,
    imageDelivery: {
      delivered: fileDeliveryByAttachmentId.size,
      failed: Math.max(0, imageAttachmentsById.size - fileDeliveryByAttachmentId.size),
    },
    imageFiles: [...fileDeliveryByAttachmentId.entries()].map(
      ([attachmentId, file]) => ({
        attachmentId,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        fileId: file.fileId,
      }),
    ),
  };
}

// Hub reply attachments: agent replies that generate images/files
// carry meta.attachments [{file_id, url, filename, mime, kind, size}]
// (muse-hub media_service.attachment_meta); some replies also embed
// /api/media/<file_id> links in the text. Either way the space
// downloads the bytes with its Hub login and re-stores them in its
// own blob storage bound to the reply message — images render and
// open large, files show as downloadable cards, refresh-safe. A
// download failure is noted honestly in the session, never silently
// dropped.
type HubAttachmentRef = {
  fileId: string;
  filename: string;
  mimeType: string;
};

function hubAttachmentRefs(message: HubMessage): HubAttachmentRef[] {
  const refs = new Map<string, HubAttachmentRef>();
  const raw = message.meta?.attachments;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const url = typeof record.url === "string" ? record.url : "";
      const fileId =
        typeof record.file_id === "string" && record.file_id
          ? record.file_id
          : (url.match(/\/api\/media\/([A-Za-z0-9._-]+)/)?.[1] ?? "");
      if (!fileId) continue;
      refs.set(fileId, {
        fileId,
        filename:
          typeof record.filename === "string" && record.filename
            ? record.filename
            : fileId,
        mimeType:
          typeof record.mime === "string" && record.mime
            ? record.mime
            : typeof record.mime_type === "string" && record.mime_type
              ? record.mime_type
              : "",
      });
    }
  }
  for (const match of message.content.matchAll(
    /\/api\/media\/([A-Za-z0-9._-]+)/g,
  )) {
    const fileId = match[1];
    if (fileId && !refs.has(fileId)) {
      refs.set(fileId, { fileId, filename: fileId, mimeType: "" });
    }
  }
  return [...refs.values()].slice(0, 6);
}

// Strip Hub media markdown/links from reply text once the files are
// synced as real attachments, so no broken image/link remains.
function stripHubMediaLinks(content: string): string {
  return content
    .replace(/!\[[^\]]*\]\([^)]*\/api\/media\/[A-Za-z0-9._-]+[^)]*\)/g, "")
    .replace(/\[[^\]]*\]\([^)]*\/api\/media\/[A-Za-z0-9._-]+[^)]*\)/g, "")
    .replace(/https?:\/\/[^\s)]*\/api\/media\/[A-Za-z0-9._-]+/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function downloadHubAttachments(
  ctx: Ctx,
  refs: HubAttachmentRef[],
): Promise<{ files: ReplyImage[]; failures: string[] }> {
  const files: ReplyImage[] = [];
  const failures: string[] = [];
  for (const ref of refs) {
    try {
      const media = await fetchHubMedia(ctx, ref.fileId);
      files.push({
        dataBase64: "",
        bytes: media.bytes,
        filename: ref.filename,
        mimeType:
          ref.mimeType ||
          media.contentType.split(";")[0] ||
          "application/octet-stream",
      });
    } catch (error) {
      failures.push(
        `${ref.filename}（${error instanceof Error ? error.message : "下载失败"}）`,
      );
    }
  }
  // 同名同因的失败只报一次（成员把同一文件附了两遍时说明里
  // 不再重复同一句，2026-12-20 截图实证）。
  return { files, failures: [...new Set(failures)] };
}

// 已损坏的 Hub 媒体附件自愈：旧版 apiHttp 只对 image/* 走二进制，
// video/audio/pdf 等被 TextDecoder 解码后存入，字节里遍布
// U+FFFD（EF BF BD），在线播不了、下载下来也是坏的。同步时
// 扫描这类附件，验出损坏就按原消息的 Hub 引用重新下载原文件，
// 原地替换同一 blobKey（消息与链接不变）；验过没问题的打标记
// 不再重复读。找不到 Hub 原文件时一小时后才重试，不刷屏。
function countReplacementChars(bytes: Uint8Array): number {
  let count = 0;
  for (let i = 0; i + 2 < bytes.length; i += 1) {
    if (bytes[i] === 0xef && bytes[i + 1] === 0xbf && bytes[i + 2] === 0xbd) {
      count += 1;
      i += 2;
    }
  }
  return count;
}

function base64ToBytes(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function repairCorruptedHubMediaAttachments(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.attachments)
    .where(eq(schema.attachments.kind, "file"))
    .orderBy(desc(schema.attachments.id))
    .limit(60);
  const candidates = rows.filter(
    (row) =>
      row.messageId !== null &&
      row.sizeBytes <= 12 * 1024 * 1024 &&
      (row.mimeType.startsWith("video/") ||
        row.mimeType.startsWith("audio/") ||
        row.mimeType === "application/pdf"),
  );
  let repaired = 0;
  for (const row of candidates) {
    const metaKey = `media-integrity-v1:${row.id}`;
    const [meta] = await db
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, metaKey))
      .limit(1);
    if (meta?.value === "ok" || meta?.value === "repaired") continue;
    if (meta?.value.startsWith("failed:")) {
      const failedAt = Number(meta.value.slice("failed:".length));
      if (Number.isFinite(failedAt) && Date.now() - failedAt < 60 * 60_000) {
        continue;
      }
    }
    const mark = async (value: string) => {
      await db
        .insert(schema.appMeta)
        .values({ key: metaKey, value })
        .onConflictDoUpdate({ target: schema.appMeta.key, set: { value } })
        .catch(() => undefined);
    };
    let bytes: Uint8Array | null = null;
    try {
      const result = await ctx.executePrivileged(privileged.blobRead, {
        spaceDir: ctx.spaceDir,
        blobKey: row.blobKey,
        expectedSize: row.sizeBytes,
        expectedMtimeMs: row.createdAt.getTime(),
        maxBytes: 16_000_000,
        offset: 0,
        length: 0,
      });
      if (result.ok && result.dataBase64) {
        bytes = base64ToBytes(result.dataBase64);
      }
    } catch {
      bytes = null;
    }
    if (!bytes) continue;
    if (countReplacementChars(bytes) <= 64) {
      await mark("ok");
      continue;
    }
    // 已损坏：按原消息 sourceKey 回 Hub 找同一文件重新下载。
    const [message] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, row.messageId as number))
      .limit(1);
    const sourceMatch = message?.sourceKey?.match(/^hub:(\d+):(\d+)$/);
    if (!sourceMatch) {
      await mark(`failed:${Date.now()}`);
      continue;
    }
    const channelId = Number(sourceMatch[1]);
    const hubMessageId = Number(sourceMatch[2]);
    const items = await fetchHubChannelMessages(
      ctx,
      channelId,
      Math.max(0, hubMessageId - 1),
      2,
    ).catch(() => [] as HubMessage[]);
    const item = items.find((entry) => entry.id === hubMessageId);
    const ref = item
      ? hubAttachmentRefs(item).find(
          (entry) => entry.filename === row.filename,
        )
      : undefined;
    if (!ref) {
      await mark(`failed:${Date.now()}`);
      continue;
    }
    const downloaded = await downloadHubAttachments(ctx, [ref]);
    const file = downloaded.files[0];
    if (!file) {
      await mark(`failed:${Date.now()}`);
      continue;
    }
    const freshBytes = file.bytes ?? base64ToBytes(file.dataBase64);
    if (
      freshBytes.length === 0 ||
      countReplacementChars(freshBytes) > 64
    ) {
      await mark(`failed:${Date.now()}`);
      continue;
    }
    const mimeType = mediaMimeOf(row.filename, file.mimeType || row.mimeType);
    await ctx.blobs.put(row.blobKey, freshBytes, { contentType: mimeType });
    await db
      .update(schema.attachments)
      .set({ sizeBytes: freshBytes.length, mimeType })
      .where(eq(schema.attachments.id, row.id));
    await mark("repaired");
    repaired += 1;
  }
  return repaired;
}

// Backfill attachments for Hub replies that landed before attachment
// sync existed (the executor said 「画好了」 but only text arrived):
// done dispatches never checked are re-polled once, their reply's
// files downloaded and bound to the existing space message. Checked
// rows are stamped so channels are not rescanned forever; a failed
// download retries on a later sync (throttled by updatedAt).
async function backfillHubAttachments(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const candidates = await db
    .select()
    .from(schema.hubDispatches)
    .where(
      and(
        eq(schema.hubDispatches.status, "done"),
        isNull(schema.hubDispatches.attachmentsSyncedAt),
      ),
    )
    .orderBy(desc(schema.hubDispatches.id))
    .limit(20);
  let synced = 0;
  for (const dispatch of candidates) {
    // A just-failed backfill waits 10 minutes before retrying.
    // 节流看上次补拉尝试时间（app_meta 单独记），不看
    // dispatch.updatedAt：成员同轮跟随消息每到一条就刷新
    // updatedAt，旧判据下 10 分钟永远重新计时、补拉被无限
    // 推迟（2026-12-20 xiaoli 30s 视频实证）。从没补拉过的
    // （首发下载刚失败）不节流，下一轮同步立即补。
    const attemptKey = `hub-attach-backfill-attempt:${dispatch.id}`;
    if (dispatch.error?.startsWith("附件补拉失败")) {
      const [attemptMeta] = await db
        .select()
        .from(schema.appMeta)
        .where(eq(schema.appMeta.key, attemptKey))
        .limit(1)
        .catch(() => [undefined]);
      const lastAttempt = Number(attemptMeta?.value ?? 0);
      if (
        Number.isFinite(lastAttempt) &&
        lastAttempt > 0 &&
        Date.now() - lastAttempt < 10 * 60_000
      ) {
        continue;
      }
    }
    // 原子认领：并发同步只有一个补拉同一派发，附件不重复存。
    const [backfillClaim] = await db
      .update(schema.hubDispatches)
      .set({ updatedAt: new Date() })
      .where(
        and(
          eq(schema.hubDispatches.id, dispatch.id),
          eq(schema.hubDispatches.status, "done"),
          isNull(schema.hubDispatches.attachmentsSyncedAt),
          eq(schema.hubDispatches.updatedAt, dispatch.updatedAt),
        ),
      )
      .returning({ id: schema.hubDispatches.id });
    if (!backfillClaim) continue;
    await db
      .insert(schema.appMeta)
      .values({ key: attemptKey, value: String(Date.now()) })
      .onConflictDoUpdate({
        target: schema.appMeta.key,
        set: { value: String(Date.now()) },
      })
      .catch(() => undefined);
    // 按绑定回复精确找（hr..hl 一轮全部），分页拉全频道窗口：
    // 旧实现只看派发后第一条 agent 消息、只拉一页，结论在
    // 过程话之后或频道消息多时补不到还盖章放弃，附件永久丢。
    const fromId =
      dispatch.hubReplyMessageId !== null
        ? Math.max(0, dispatch.hubReplyMessageId - 1)
        : dispatch.hubMessageId;
    const items = await fetchHubChannelMessages(
      ctx,
      dispatch.hubChannelId,
      fromId,
      30,
    ).catch(() => null);
    if (!items) continue;
    const lastBoundId =
      dispatch.hubLastReplyMessageId ?? dispatch.hubReplyMessageId;
    const turnItems = items.filter(
      (item) =>
        item.sender_type === "agent" &&
        item.sender_id === dispatch.hubAgentId &&
        (dispatch.hubReplyMessageId !== null
          ? item.id >= dispatch.hubReplyMessageId &&
            (lastBoundId === null || item.id <= lastBoundId)
          : item.id > dispatch.hubMessageId),
    );
    // 窗口没覆盖到绑定回复（频道太长/消息被删）：不盖章，
    // 留待下次；连续补不到由 error 节流，不刷屏。
    if (
      dispatch.hubReplyMessageId !== null &&
      !turnItems.some((item) => item.id === dispatch.hubReplyMessageId)
    ) {
      await db
        .update(schema.hubDispatches)
        .set({
          error: "附件补拉失败：频道窗口里没找到绑定回复",
          updatedAt: new Date(),
        })
        .where(eq(schema.hubDispatches.id, dispatch.id));
      continue;
    }
    let storedTotal = 0;
    const failures: string[] = [];
    let sawRefs = false;
    for (const item of turnItems) {
      const refs = hubAttachmentRefs(item);
      if (refs.length === 0) continue;
      sawRefs = true;
      const [spaceReply] = await db
        .select()
        .from(schema.messages)
        .where(
          eq(
            schema.messages.sourceKey,
            `hub:${dispatch.hubChannelId}:${item.id}`,
          ),
        )
        .limit(1);
      if (!spaceReply) {
        failures.push(`回复 #${item.id} 还没进空间`);
        continue;
      }
      const existing = await db
        .select({ filename: schema.attachments.filename })
        .from(schema.attachments)
        .where(eq(schema.attachments.messageId, spaceReply.id));
      const existingNames = new Set(existing.map((row) => row.filename));
      const missingRefs = refs.filter(
        (ref) => !existingNames.has(ref.filename),
      );
      if (missingRefs.length === 0) continue;
      const downloaded = await downloadHubAttachments(ctx, missingRefs);
      failures.push(...downloaded.failures);
      let stored = 0;
      for (const file of downloaded.files) {
        try {
          await storeReplyAttachment(ctx, {
            sessionId: dispatch.sessionId,
            messageId: spaceReply.id,
            dataBase64: file.dataBase64,
          bytes: file.bytes,
            filename: file.filename,
            mimeType: file.mimeType,
          });
          stored += 1;
        } catch (error) {
          failures.push(
            `${file.filename}（${error instanceof Error ? error.message : "保存失败"}）`,
          );
        }
      }
      if (stored > 0) {
        storedTotal += stored;
        const cleaned = stripHubMediaLinks(spaceReply.content);
        if (cleaned !== spaceReply.content) {
          await db
            .update(schema.messages)
            .set({ content: cleaned })
            .where(eq(schema.messages.id, spaceReply.id));
        }
      }
    }
    if (storedTotal > 0) synced += storedTotal;
    const uniqueFailures = [...new Set(failures)];
    if (uniqueFailures.length > 0 && sawRefs) {
      // 有附件没补上就不盖章（旧实现部分成功就盖章，剩余附件
      // 永久放弃）：attachmentsSyncedAt 留空，10 分钟节流后
      // 只重试缺的（已存的按文件名跳过，不重复下载）。
      await db
        .update(schema.hubDispatches)
        .set({
          error: `附件补拉失败：${uniqueFailures.join("、")}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.hubDispatches.id, dispatch.id));
      if (storedTotal > 0) {
        await insertSystemNoteOnce(ctx, {
          sessionId: dispatch.sessionId,
          memberId: dispatch.memberId,
          content: `这位成员回复里的部分附件没能从 Hub 同步过来：${uniqueFailures.join("、")}。已同步的附件在回复下方，空间会继续自动补拉。`,
          replyToId: dispatch.userMessageId,
          sourceKey: `hub-attach-partial:${dispatch.id}`,
        }).catch(() => false);
      }
    } else {
      await db
        .update(schema.hubDispatches)
        .set({
          attachmentsSyncedAt: new Date(),
          error: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.hubDispatches.id, dispatch.id));
    }
  }
  if (synced > 0) ctx.invalidateQueries();
  return synced;
}

// 附件补拉成功后清掉旧的「暂时没能同步」系统提示：提示里点名
// 的文件在同会话已有附件落库，就说明已解决，留着会误导用户
// 以为还没同步（2026-12-20 审计实证）。只删能确证已解决的，
// 解析不出文件名或文件仍缺的提示原样保留。
async function cleanupResolvedHubAttachmentNotes(
  ctx: Ctx,
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const notes = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.senderType, "system"),
        like(schema.messages.content, "%没能从 Hub 同步过来%"),
        isNull(schema.messages.supersededAt),
      ),
    )
    .orderBy(desc(schema.messages.id))
    .limit(50)
    .catch(() => []);
  let removed = 0;
  for (const note of notes) {
    if (note.sessionId === null) continue;
    const filenames = [
      ...new Set(
        [...note.content.matchAll(/[:：、]\s*([^（：、\s]+)\s*（/g)]
          .map((match) => match[1] ?? "")
          .filter((name) => name.includes(".")),
      ),
    ];
    if (filenames.length === 0) continue;
    const present = await db
      .select({ filename: schema.attachments.filename })
      .from(schema.attachments)
      .where(
        and(
          eq(schema.attachments.sessionId, note.sessionId),
          inArray(schema.attachments.filename, filenames),
        ),
      )
      .catch(() => []);
    const presentNames = new Set(present.map((row) => row.filename));
    if (!filenames.every((name) => presentNames.has(name))) continue;
    await db
      .delete(schema.messages)
      .where(eq(schema.messages.id, note.id))
      .catch(() => undefined);
    removed += 1;
  }
  if (removed > 0) ctx.invalidateQueries();
  return removed;
}

// Hub 回复拉取三件事（2026-12-19 执行三号「回复了但空间没接收」
// 实证后补齐）：
// 1) 空间派发的回复照旧绑 dispatch 拉回原会话；
// 2) Hub 生成失败会在频道落一条 system 消息（meta 带
//    retry_message_id / failed_agent_id）——认出来立即结算失败
//    并如实说明，不再干等 15 分钟/表态 3 分钟才超时（执行三号
//    表态与「你觉得呢？」都是 Hub 当场 MuseDirectError 失败，
//    不是封号、不是卡死）；
// 3) 超时/表态超时/Hub 失败后迟到的回复（Hub 里重试成功等）
//    补入原会话，不串话：迟到回复只认同一 agent 下一条派发
//    之前的那条（派发标记命中除外）。用户主动停止等待/停链/
//    停讨论的派发不拉回，尊重停止语义。
// 另外 syncHubInbound 把 Hub 单聊频道里空间之外的往来（Wang
// 在 Hub 里直接问成员、成员主动推送）同步进该成员的 1v1 会话，
// 新成员入座后其全部未同步单聊往来都会补进来。

type HubDispatchRow = typeof schema.hubDispatches.$inferSelect;

function hubMetaNumber(message: HubMessage, key: string): number | null {
  const value = message.meta?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hubMessageTime(message: HubMessage): Date {
  const raw = (message.created_at ?? "").trim();
  const parsed = raw
    ? new Date(/Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`)
    : new Date(NaN);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

// 分页拉一个频道 afterId 之后的消息。省略 after_id 时 Hub
// 返回最近 100 条而不是最早 100 条（2026-12-19 对账实证：
// 总管单聊省略参数只拿到 id675 起的最近 100 条，更早往来
// 被跳过且入站游标直接越过、永久丢失）；after_id=0 被 Hub
// 拒绝（422，必须 >0），page 参数无效。所以从头拉时用
// after_id=1 升序分页，再合并一页最近消息补上可能的 id=1
// （频道总消息 >100 且 id=1 在本频道时仍可能漏那一条——
// 那是 Hub 第一条消息，实际只可能是 #general 的首条真人
// 消息，不影响回复同步）。窗口足够大，频道消息多时真实
// 回复不会被挤出窗口假超时。
async function fetchHubChannelMessages(
  ctx: Ctx,
  channelId: number,
  afterId: number,
  maxPages = 20,
): Promise<HubMessage[]> {
  const items: HubMessage[] = [];
  let cursor = afterId;
  if (cursor === 0) {
    const latest = await hubCall<{ items: HubMessage[] }>(
      ctx,
      `/api/channels/${channelId}/messages?page_size=100`,
      {},
      "拉取 Hub 消息",
    );
    items.push(...(latest.items ?? []));
    cursor = 1;
  }
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await hubCall<{ items: HubMessage[] }>(
      ctx,
      `/api/channels/${channelId}/messages?after_id=${cursor}&page_size=100`,
      {},
      "拉取 Hub 消息",
    );
    const pageItems = page.items ?? [];
    items.push(...pageItems);
    if (pageItems.length < 100) break;
    const nextCursor = pageItems[pageItems.length - 1]?.id ?? cursor;
    if (nextCursor <= cursor) break;
    cursor = nextCursor;
  }
  const seen = new Set<number>();
  return items
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .sort((a, b) => a.id - b.id);
}

function hubDispatchLateEligible(row: HubDispatchRow): boolean {
  if (
    row.status !== "failed" ||
    row.hubReplyMessageId !== null ||
    row.hubMessageId <= 0
  ) {
    return false;
  }
  if (Date.now() - row.createdAt.getTime() > 7 * 24 * 60 * 60_000) {
    return false;
  }
  const error = row.error ?? "";
  return (
    error === "超过 15 分钟没等到回复" ||
    error === "表态超时，未表态" ||
    // 重新发送时旧派发被标失败，但成员可能已在为旧派发干活：
    // 旧回复仍属同一条问题，迟到补回原会话（已回复守卫防
    // 与新派发回复重复），不再丢进单聊或直接消失。
    error === "已重新发送" ||
    error.startsWith("Hub 回复失败")
  );
}

// 用户明确叫停/改题的派发：回复按语义丢弃，但必须在单聊入站
// 预留住，不能被当主动推送塞进 1v1 串话。
function hubDispatchDiscarded(row: HubDispatchRow): boolean {
  if (row.status !== "failed" || row.hubMessageId <= 0) return false;
  if (Date.now() - row.createdAt.getTime() > 7 * 24 * 60 * 60_000) {
    return false;
  }
  const error = row.error ?? "";
  return (
    error === "已停止等待" ||
    error === "流水线已停止" ||
    error === "已编辑重新生成"
  );
}

// 这条派发在 Hub 里生成失败的 system 消息：retry_message_id 精确
// 指向派发消息优先；没有该字段时退到 failed_agent_id 且必须在
// 同 agent 下一条派发之前，避免把别人的失败算到这条头上。
function hubFailureMessage(
  items: HubMessage[],
  dispatch: HubDispatchRow,
  nextPromptId: number | null,
): HubMessage | undefined {
  return items.find((item) => {
    if (item.id <= dispatch.hubMessageId || item.sender_type !== "system") {
      return false;
    }
    const retryId = hubMetaNumber(item, "retry_message_id");
    if (retryId !== null) return retryId === dispatch.hubMessageId;
    return (
      hubMetaNumber(item, "failed_agent_id") === dispatch.hubAgentId &&
      (nextPromptId === null || item.id < nextPromptId)
    );
  });
}

function hubFailureDetail(message: HubMessage): string {
  const detail = message.content
    .replace(/^⚠️\s*/, "")
    .replace(/（可点击重试）[。.]?$/, "")
    .trim();
  return detail || "Hub 里这一轮生成失败";
}

// 失败说明精简成一行：说清「已送达、是生成失败」和下一步，
// 不再三行重复解释。MuseDirectError 是网络/代理层瞬时错误，
// 直接点名；其他详情截断保留要点。
function hubFailureNote(
  memberName: string,
  detail: string,
  tail: string,
): string {
  const short = /MuseDirectError/.test(detail)
    ? "MuseDirectError 网络/代理"
    : detail.replace(/\s+/g, " ").slice(0, 48);
  return `${memberName} 回复失败（已送达 Hub，生成失败：${short}），${tail}`;
}

// 系统说明幂等落库：sourceKey 唯一索引兜底并发，另按
// (sessionId, memberId, content) 查存量——同一成员同一种
// 失败在同一会话只留一条。实证：表态指令与「你觉得呢？」
// 两次 MuseDirectError 各落一条相同说明，表态原消息不
// 显示，两条说明挨在一起像重复刷屏；每条问题自己的状态
// 行（回复失败·重新发送）已足够标明各自结果。
async function insertSystemNoteOnce(
  ctx: Ctx,
  note: {
    sessionId: number;
    memberId: number | null;
    content: string;
    replyToId: number | null;
    sourceKey: string;
  },
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.senderType, "system"),
        eq(schema.messages.sessionId, note.sessionId),
        eq(schema.messages.content, note.content),
        note.memberId === null
          ? isNull(schema.messages.memberId)
          : eq(schema.messages.memberId, note.memberId),
      ),
    )
    .limit(1);
  if (existing) return false;
  const [inserted] = await db
    .insert(schema.messages)
    .values({
      sessionId: note.sessionId,
      senderType: "system",
      memberId: note.memberId,
      senderName: "系统",
      content: note.content,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: note.replyToId,
      sourceKey: note.sourceKey,
    })
    .onConflictDoNothing()
    .returning({ id: schema.messages.id });
  return Boolean(inserted);
}

// 一轮多条跟随（2026-12-19 晚实证：执行三号先发过程话「正在
// 打开抖音链接…」，用浏览器工具后才发结论；空间收到第一条就把
// 派发结算关闭，结论被单聊入站当主动推送塞进 1v1，原会话只剩
// 过程话，Wang 截图说「完全不行」）。成员一轮在 Hub 里是多条
// agent 消息（过程话/工具后结论/附件可各一条，工具卡本身不是
// Hub 消息、同步不到，结论与附件能到）。第一条落地只结算等待，
// 派发保持跟随：同一轮后续消息持续补进原会话，直到下一派发、
// 单聊里真人新消息、生成失败划界，或静默超过 6 小时才关门。
// 主动推送（meta.proactive_push）与机器推送不算本轮回复，仍走
// 单聊入站进 1v1；已被入站抢先塞进 1v1 的本轮消息搬回原会话。
const HUB_FOLLOW_UP_QUIET_MS = 6 * 60 * 60_000;

function isHubMachinePush(content: string): boolean {
  return /定时任务.*已触发|scheduled web artifact action|Meta Sentinel|Sentinel 审批/.test(
    content,
  );
}

// 本轮的右边界（不含）：同 agent 下一条派发提示；单聊频道里
// 真人新消息（新一轮开始；群聊里真人说话不划界，成员可能还
// 在为上一派发干活）；跟随阶段再加本派发的生成失败消息。
// 群频道集合（#general + 每空间会话专属频道）：群频道里真人
// 消息是空间派发，不作划界；只有 DM 单聊里真人新问题才划界。
async function loadHubGroupChannelIds(
  ctx: Ctx,
  generalChannelId: number | null,
): Promise<Set<number>> {
  const ids = new Set<number>();
  if (generalChannelId !== null) ids.add(generalChannelId);
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.appMeta)
    .where(like(schema.appMeta.key, "hub-session-channel:%"))
    .catch(() => []);
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as { channelId?: unknown };
      if (typeof parsed.channelId === "number") ids.add(parsed.channelId);
    } catch {
      // 映射损坏忽略。
    }
  }
  return ids;
}

function hubTurnBoundaryId(args: {
  items: HubMessage[];
  dispatch: HubDispatchRow;
  channelDispatches: HubDispatchRow[];
  generalChannelId: number | null;
  groupChannelIds?: Set<number>;
  includeFailure: boolean;
}): number | null {
  const { dispatch } = args;
  let boundary: number | null = null;
  const consider = (id: number) => {
    if (id > dispatch.hubMessageId && (boundary === null || id < boundary)) {
      boundary = id;
    }
  };
  for (const row of args.channelDispatches) {
    if (
      row.hubAgentId === dispatch.hubAgentId &&
      row.hubMessageId > dispatch.hubMessageId
    ) {
      consider(row.hubMessageId);
    }
  }
  if (
    dispatch.hubChannelId !== args.generalChannelId &&
    !args.groupChannelIds?.has(dispatch.hubChannelId)
  ) {
    const promptIds = new Set(
      args.channelDispatches
        .map((row) => row.hubMessageId)
        .filter((id) => id > 0),
    );
    for (const item of args.items) {
      if (
        item.sender_type === "human" &&
        item.id > dispatch.hubMessageId &&
        !promptIds.has(item.id)
      ) {
        consider(item.id);
      }
    }
  }
  if (args.includeFailure) {
    const failure = hubFailureMessage(args.items, dispatch, boundary);
    if (failure) consider(failure.id);
  }
  return boundary;
}

function hubTurnMessages(args: {
  items: HubMessage[];
  dispatch: HubDispatchRow;
  boundaryId: number | null;
  claimedReplyIds: Set<number>;
}): HubMessage[] {
  const { dispatch } = args;
  const inRange = args.items.filter((item) => {
    if (item.id <= dispatch.hubMessageId) return false;
    // 已跟随补入过的（<= hubLastReplyMessageId）不再逐条重查
    // 入库状态：窗口从上次回复处起拉后它们本就不在窗口里，
    // 混合窗口（同频道另一派发更早）带进来也直接跳过。附件
    // 补拉走 backfillHubAttachments（attachmentsSyncedAt 为空
    // 时按 hr..hl 精确补），不靠这里重扫。
    if (
      dispatch.hubLastReplyMessageId !== null &&
      item.id <= dispatch.hubLastReplyMessageId &&
      item.id !== dispatch.hubReplyMessageId
    ) {
      return false;
    }
    if (args.boundaryId !== null && item.id >= args.boundaryId) return false;
    if (item.sender_type !== "agent" || item.sender_id !== dispatch.hubAgentId) {
      return false;
    }
    const isFirstReply = item.id === dispatch.hubReplyMessageId;
    if (!isFirstReply && args.claimedReplyIds.has(item.id)) return false;
    if (
      item.content.trim().length === 0 &&
      hubAttachmentRefs(item).length === 0
    ) {
      return false;
    }
    if (!isFirstReply && item.meta?.proactive_push) return false;
    if (!isFirstReply && isHubMachinePush(item.content)) return false;
    return true;
  });
  // 间隔断轮：与上一条本轮消息间隔超过静默时限的，不再算
  // 本轮（群聊里没有真人划界时，防把之后别场次的发言抢进
  // 旧会话）。首条回复永远保留。
  const turn: HubMessage[] = [];
  // 间隔种子取已跟随到的最后一条时间：窗口截断（从上次回复
  // 处起拉）时第一条新消息与上一条的真实间隔不变，不会因
  // 窗口里没有中间消息被误判断轮。
  let prevTime = Math.max(
    dispatch.createdAt.getTime(),
    dispatch.lastReplyAt?.getTime() ?? 0,
  );
  for (const item of inRange) {
    const itemTime = hubMessageTime(item).getTime();
    if (
      (turn.length > 0 || dispatch.lastReplyAt !== null) &&
      item.id !== dispatch.hubReplyMessageId &&
      itemTime - prevTime > HUB_FOLLOW_UP_QUIET_MS
    ) {
      break;
    }
    turn.push(item);
    prevTime = Math.max(prevTime, itemTime);
  }
  return turn;
}

// 后续消息落地后，流水线步/讨论回合的成果指针跟到最新一条
// （过程话先到时指针指过程话，结论到了改指结论；表态结论里
// 的【表态】补记票数）。下一步若已派发，输入已喂出无法追回，
// 但 executeChainStep 会把上一步全部回复一起喂，结论只要在
// 下一步执行前落地就不会丢。
async function noteHubFollowUpPointers(
  ctx: Ctx,
  dispatch: HubDispatchRow,
  messageId: number,
  content: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.chainSteps)
    .set({ replyMessageId: messageId, updatedAt: new Date() })
    .where(
      and(
        eq(schema.chainSteps.userMessageId, dispatch.userMessageId),
        eq(schema.chainSteps.memberId, dispatch.memberId),
        eq(schema.chainSteps.status, "done"),
      ),
    )
    .catch(() => undefined);
  const [turn] = await db
    .select()
    .from(schema.discussionTurns)
    .where(
      and(
        eq(schema.discussionTurns.userMessageId, dispatch.userMessageId),
        eq(schema.discussionTurns.memberId, dispatch.memberId),
        eq(schema.discussionTurns.status, "done"),
      ),
    )
    .limit(1);
  if (turn) {
    const voteMatch = content.match(/【表态】\s*(赞成|保留|反对)/);
    await db
      .update(schema.discussionTurns)
      .set({
        replyMessageId: messageId,
        vote: turn.vote || (voteMatch?.[1] ?? ""),
        updatedAt: new Date(),
      })
      .where(eq(schema.discussionTurns.id, turn.id))
      .catch(() => undefined);
  }
}

// 把一条本轮 Hub 消息补进原会话：没入库的新发（带附件转存）；
// 已被单聊入站抢先塞进该成员 1v1 的搬回原会话（附件会话同步
// 搬）；已在原会话的只补缺失附件。source_key 幂等，重复同步
// 不重复入库、不重复存附件（按文件名判缺）。
async function importHubTurnMessage(
  ctx: Ctx,
  member: MemberRow,
  dispatch: HubDispatchRow,
  item: HubMessage,
): Promise<{
  changed: boolean;
  messageId: number | null;
  attachmentFailures: string[];
}> {
  const db = ctx.db<typeof schema>();
  const sourceKey = `hub:${dispatch.hubChannelId}:${item.id}`;
  const refs = hubAttachmentRefs(item);
  const itemTime = hubMessageTime(item);
  let [existing] = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.sourceKey, sourceKey))
    .limit(1);
  let changed = false;
  const attachmentFailures: string[] = [];
  if (!existing) {
    // 已由总管中转入库的同一条回复（source_key 不是 hub:）：
    // 首条回复只要已有成员回复就不重发；后续消息内容与已
    // 入库回复完全相同也不重发，只补附件。防历史补扫把旧
    // 回复在会话里重复发一遍。
    const priorReplies = await db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.replyToId, dispatch.userMessageId),
          eq(schema.messages.senderType, "member"),
          eq(schema.messages.memberId, dispatch.memberId),
          isNull(schema.messages.supersededAt),
        ),
      )
      .orderBy(asc(schema.messages.id));
    const normalize = (text: string) =>
      text.replace(/RT-DISPATCH-\d+/g, "").replace(/\s+/g, " ").trim();
    const itemText = normalize(stripHubMediaLinks(item.content));
    // 内容相同的多条附件消息（正文同为「（见附件）」）靠已绑
    // 附件文件名区分：存量误折恢复的行没 source_key，同步补绑
    // 时别把第二条附件消息认到第一条上、附件串行。
    const priorAttachments =
      refs.length > 0 && priorReplies.length > 0
        ? await db
            .select({
              messageId: schema.attachments.messageId,
              filename: schema.attachments.filename,
            })
            .from(schema.attachments)
            .where(
              inArray(
                schema.attachments.messageId,
                priorReplies.map((row) => row.id),
              ),
            )
        : [];
    const attachmentNamesByMessage = new Map<number, Set<string>>();
    for (const att of priorAttachments) {
      if (att.messageId === null) continue;
      const names = attachmentNamesByMessage.get(att.messageId) ?? new Set();
      names.add(att.filename);
      attachmentNamesByMessage.set(att.messageId, names);
    }
    const contentMatches = priorReplies.filter(
      (row) =>
        !(row.sourceKey ?? "").startsWith("hub:") &&
        itemText.length > 0 &&
        normalize(row.content) === itemText,
    );
    const duplicate =
      item.id === dispatch.hubReplyMessageId
        ? priorReplies[0]
        : (contentMatches.find((row) =>
            refs.every((ref) =>
              attachmentNamesByMessage.get(row.id)?.has(ref.filename),
            ),
          ) ??
          (contentMatches.length === 1 ? contentMatches[0] : undefined));
    if (duplicate) {
      existing = duplicate;
      if (!existing.sourceKey) {
        await db
          .update(schema.messages)
          .set({ sourceKey })
          .where(eq(schema.messages.id, existing.id))
          .catch(() => undefined);
      }
    }
  }
  if (!existing) {
    const { files, failures } =
      refs.length > 0
        ? await downloadHubAttachments(ctx, refs)
        : { files: [], failures: [] };
    attachmentFailures.push(...failures);
    const content = (
      files.length > 0 ? stripHubMediaLinks(item.content) : item.content
    )
      .replace(/RT-DISPATCH-\d+/g, "")
      .trim();
    const posted = await postSeatReply(ctx, member, {
      content: content || "（见附件）",
      replyToMessageId: dispatch.userMessageId,
      sessionId: dispatch.sessionId,
      files,
      durationMs: Math.max(
        0,
        itemTime.getTime() - dispatch.createdAt.getTime(),
      ),
      route: "hub",
      attachmentOrigin: "hub",
      sourceKey,
      executionId: dispatch.executionId ?? null,
      revision: dispatch.messageRevision ?? null,
      trustedDispatch: true,
    });
    [existing] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, posted.messageId))
      .limit(1);
    // 真迟到（编辑/停止/已被新执行取代）只留审计行：不算新
    // 落地、不更新链/讨论成果指针，免得旧轮结论冒充当前成果。
    changed = posted.accepted;
    if (existing && Date.now() - itemTime.getTime() > 5 * 60_000) {
      await db
        .update(schema.messages)
        .set({ createdAt: itemTime })
        .where(eq(schema.messages.id, existing.id))
        .catch(() => undefined);
    }
  }
  if (!existing) return { changed, messageId: null, attachmentFailures };
  // 错会话搬回：只搬该成员 1v1 里、未被引用的本轮消息，不动
  // 用户在其他会话里的人工内容。
  if (
    existing.sessionId !== dispatch.sessionId &&
    existing.senderType === "member" &&
    existing.memberId === dispatch.memberId &&
    existing.supersededAt === null &&
    (existing.replyToId === null ||
      existing.replyToId === dispatch.userMessageId) &&
    existing.sessionId !== null
  ) {
    const [fromSession] = await db
      .select({ directMemberId: schema.sessions.directMemberId })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, existing.sessionId))
      .limit(1);
    if (fromSession?.directMemberId === dispatch.memberId) {
      const [moved] = await db
        .update(schema.messages)
        .set({
          sessionId: dispatch.sessionId,
          replyToId: dispatch.userMessageId,
          createdAt: itemTime,
        })
        .where(
          and(
            eq(schema.messages.id, existing.id),
            eq(schema.messages.sessionId, existing.sessionId),
          ),
        )
        .returning({ id: schema.messages.id });
      if (moved) {
        await db
          .update(schema.attachments)
          .set({ sessionId: dispatch.sessionId })
          .where(eq(schema.attachments.messageId, existing.id))
          .catch(() => undefined);
        await touchSession(ctx, dispatch.sessionId).catch(() => undefined);
        changed = true;
        existing = {
          ...existing,
          sessionId: dispatch.sessionId,
          replyToId: dispatch.userMessageId,
        };
      }
    }
  } else if (
    existing.sessionId === dispatch.sessionId &&
    existing.replyToId === null &&
    existing.senderType === "member" &&
    existing.memberId === dispatch.memberId
  ) {
    await db
      .update(schema.messages)
      .set({ replyToId: dispatch.userMessageId })
      .where(eq(schema.messages.id, existing.id))
      .catch(() => undefined);
  }
  // 补缺失附件（首发下载失败、搬回时附件没跟上等）。
  if (refs.length > 0 && existing.sessionId === dispatch.sessionId) {
    const bound = await db
      .select({ filename: schema.attachments.filename })
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, existing.id));
    const boundNames = new Set(bound.map((row) => row.filename));
    const missing = refs.filter((ref) => !boundNames.has(ref.filename));
    if (missing.length > 0) {
      const { files, failures } = await downloadHubAttachments(ctx, missing);
      attachmentFailures.push(...failures);
      for (const file of files) {
        const stored = await storeReplyAttachment(ctx, {
          sessionId: dispatch.sessionId,
          messageId: existing.id,
          dataBase64: file.dataBase64,
          bytes: file.bytes,
          filename: file.filename,
          mimeType: file.mimeType,
          origin: "hub",
        }).catch(() => null);
        if (stored !== null) changed = true;
        else attachmentFailures.push(`${file.filename}（保存失败）`);
      }
    }
  }
  if (attachmentFailures.length > 0) {
    await insertSystemNoteOnce(ctx, {
      sessionId: dispatch.sessionId,
      memberId: dispatch.memberId,
      content: `${member.name} 回复里的附件暂时没能从 Hub 同步过来：${attachmentFailures.join("、")}。空间会自动补拉，补上后会显示在回复下方。`,
      replyToId: dispatch.userMessageId,
      sourceKey: `hub-attach-fail:${dispatch.hubChannelId}:${item.id}`,
    }).catch(() => false);
  }
  if (existing.supersededAt === null) {
    await noteHubFollowUpPointers(ctx, dispatch, existing.id, existing.content);
  }
  return { changed, messageId: existing.id, attachmentFailures };
}

// 跟随一轮：把边界内的全部本轮消息逐条补入，判定是否关门。
async function syncHubTurnFollowUps(
  ctx: Ctx,
  args: {
    member: MemberRow;
    dispatch: HubDispatchRow;
    items: HubMessage[];
    channelDispatches: HubDispatchRow[];
    claimedReplyIds: Set<number>;
    generalChannelId: number | null;
    groupChannelIds?: Set<number>;
    windowComplete: boolean;
    maxItemId: number;
  },
): Promise<{
  landed: number;
  changedAny: boolean;
  lastReplyHubMessageId: number | null;
  lastReplyAt: Date | null;
  closed: boolean;
  attachmentFailures: number;
}> {
  const { dispatch } = args;
  const boundaryId = hubTurnBoundaryId({
    items: args.items,
    dispatch,
    channelDispatches: args.channelDispatches,
    generalChannelId: args.generalChannelId,
    groupChannelIds: args.groupChannelIds,
    includeFailure: true,
  });
  const turnMessages = hubTurnMessages({
    items: args.items,
    dispatch,
    boundaryId,
    claimedReplyIds: args.claimedReplyIds,
  });
  let landed = 0;
  let changedAny = false;
  let attachmentFailures = 0;
  let lastReplyHubMessageId = dispatch.hubLastReplyMessageId;
  let lastReplyAt = dispatch.lastReplyAt;
  for (const item of turnMessages) {
    const result = await importHubTurnMessage(
      ctx,
      args.member,
      dispatch,
      item,
    ).catch(() => null);
    if (!result) continue;
    attachmentFailures += result.attachmentFailures.length;
    if (result.changed) {
      changedAny = true;
      if (item.id !== dispatch.hubReplyMessageId) landed += 1;
    }
    if (
      lastReplyHubMessageId === null ||
      item.id > lastReplyHubMessageId
    ) {
      lastReplyHubMessageId = item.id;
    }
    const itemTime = hubMessageTime(item);
    if (!lastReplyAt || itemTime.getTime() > lastReplyAt.getTime()) {
      lastReplyAt = itemTime;
    }
  }
  // 过程话之后生成失败、且失败就是边界：如实说明没有结论了
  // （只说近 24 小时的，历史补扫不往旧会话塞说明）。
  const failure = hubFailureMessage(
    args.items,
    dispatch,
    hubTurnBoundaryId({
      items: args.items,
      dispatch,
      channelDispatches: args.channelDispatches,
      generalChannelId: args.generalChannelId,
      groupChannelIds: args.groupChannelIds,
      includeFailure: false,
    }),
  );
  if (
    failure &&
    boundaryId === failure.id &&
    dispatch.hubReplyMessageId !== null &&
    failure.id > dispatch.hubReplyMessageId &&
    Date.now() - hubMessageTime(failure).getTime() < 24 * 60 * 60_000
  ) {
    const noted = await insertSystemNoteOnce(ctx, {
      sessionId: dispatch.sessionId,
      memberId: dispatch.memberId,
      content: hubFailureNote(
        args.member.name,
        hubFailureDetail(failure),
        "上面的过程消息之后没有结论，点「重新发送」再试。",
      ),
      replyToId: dispatch.userMessageId,
      sourceKey: `hub-failure:${dispatch.hubChannelId}:${failure.id}`,
    }).catch(() => false);
    if (noted) changedAny = true;
  }
  const lastTurnAt =
    lastReplyAt ?? dispatch.lastReplyAt ?? dispatch.updatedAt;
  const quietClosed =
    Date.now() - lastTurnAt.getTime() > HUB_FOLLOW_UP_QUIET_MS;
  const boundarySeen =
    boundaryId !== null &&
    (args.windowComplete || args.maxItemId >= boundaryId);
  const closed =
    quietClosed || (boundarySeen && attachmentFailures === 0);
  return {
    landed,
    changedAny,
    lastReplyHubMessageId,
    lastReplyAt,
    closed,
    attachmentFailures,
  };
}

// 存量误折恢复（2026-12-20 实证）：旧版首条回复结算执行后，
// 同轮后续消息被判迟到折成旧版本（superseded 且 source_key
// 为空，附件已存但看不到）。只恢复能从数据确证是同轮后续的：
// 问题未被编辑（revision 一致、问题本身未作废）、latest 执行
// 是 replied 且没被新执行取代、有一条 done 的 Hub 派发绑着
// 这个执行、且已有正常显示的首条回复。判定不了（真迟到/
// 中转被拒写回/无派发绑定）一律不乱恢复。旧版跟随同步每轮
// 都把同一条后续重复折叠入库（迟到行不占幂等键），同内容
// 副本成串留在界面折叠展示——确证组内只恢复最早一条，重复
// 副本连同其附件副本删除（blob 进 GC 队列），误报的「未覆
// 盖当前问题」系统说明一并删除。幂等，可重复跑。
const MISFOLDED_LATE_NOTE =
  "这条回复对应的执行已停止、被编辑替代或已结算，未覆盖当前问题。";
async function repairMisFoldedHubFollowUps(ctx: Ctx): Promise<{
  recovered: number;
  recoveredMessageIds: number[];
  removedDuplicates: number;
  skipped: number;
}> {
  const db = ctx.db<typeof schema>();
  const candidates = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.senderType, "member"),
        isNotNull(schema.messages.supersededAt),
        isNull(schema.messages.sourceKey),
        isNotNull(schema.messages.replyToId),
        isNotNull(schema.messages.memberId),
      ),
    )
    .orderBy(asc(schema.messages.id))
    .limit(500);
  let skipped = 0;
  let removedDuplicates = 0;
  const recoveredMessageIds: number[] = [];
  const groups = new Map<string, MessageRow[]>();
  for (const row of candidates) {
    const key = `${row.replyToId}:${row.memberId}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const first = group[0];
    if (!first || first.replyToId === null || first.memberId === null) {
      skipped += group.length;
      continue;
    }
    const [question] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, first.replyToId))
      .limit(1);
    const execution = question
      ? await latestExecution(ctx, question.id, first.memberId)
      : null;
    const [dispatch] =
      question && execution
        ? await db
            .select({ id: schema.hubDispatches.id })
            .from(schema.hubDispatches)
            .where(
              and(
                eq(schema.hubDispatches.userMessageId, question.id),
                eq(schema.hubDispatches.memberId, first.memberId),
                eq(schema.hubDispatches.status, "done"),
                eq(schema.hubDispatches.executionId, execution.id),
              ),
            )
            .limit(1)
        : [];
    const accepted = question
      ? await db
          .select()
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.replyToId, question.id),
              eq(schema.messages.senderType, "member"),
              eq(schema.messages.memberId, first.memberId),
              isNull(schema.messages.supersededAt),
            ),
          )
          .orderBy(asc(schema.messages.id))
      : [];
    if (
      !question ||
      question.senderType !== "user" ||
      question.supersededAt !== null ||
      !execution ||
      execution.status !== "replied" ||
      execution.revision !== (question.revision ?? 1) ||
      !dispatch ||
      accepted.length === 0
    ) {
      skipped += group.length;
      continue;
    }
    const firstAcceptedId = accepted[0]?.id ?? Number.MAX_SAFE_INTEGER;
    const attachmentRows = await db
      .select({
        messageId: schema.attachments.messageId,
        filename: schema.attachments.filename,
        sizeBytes: schema.attachments.sizeBytes,
        blobKey: schema.attachments.blobKey,
        posterBlobKey: schema.attachments.posterBlobKey,
      })
      .from(schema.attachments)
      .where(
        inArray(schema.attachments.messageId, [
          ...accepted.map((row) => row.id),
          ...group.map((row) => row.id),
        ]),
      );
    const signatureOf = (row: MessageRow) =>
      `${row.content}\n${attachmentRows
        .filter((att) => att.messageId === row.id)
        .map((att) => `${att.filename}:${att.sizeBytes}`)
        .sort()
        .join("|")}`;
    const seenSignatures = new Set(accepted.map(signatureOf));
    let recoveredHere = 0;
    for (const row of group) {
      const signature = signatureOf(row);
      if (row.id < firstAcceptedId) {
        skipped += 1;
        continue;
      }
      if (seenSignatures.has(signature)) {
        // 重复折叠副本：正文已有一条正常显示的同签名消息，
        // 副本删掉不再成串折叠占屏；附件副本 blob 进 GC。
        const duplicateAttachments = attachmentRows.filter(
          (att) => att.messageId === row.id,
        );
        for (const att of duplicateAttachments) {
          for (const blobKey of [att.blobKey, att.posterBlobKey]) {
            if (!blobKey) continue;
            await db
              .insert(schema.blobGcQueue)
              .values({
                blobKey,
                reason: "同轮后续重复折叠副本清理",
                status: "pending",
              })
              .onConflictDoNothing()
              .catch(() => undefined);
          }
        }
        await db
          .delete(schema.attachments)
          .where(eq(schema.attachments.messageId, row.id));
        const deleted = await db
          .delete(schema.messages)
          .where(
            and(
              eq(schema.messages.id, row.id),
              isNotNull(schema.messages.supersededAt),
              isNull(schema.messages.sourceKey),
            ),
          )
          .returning({ id: schema.messages.id });
        if (deleted.length > 0) {
          removedDuplicates += 1;
          recoveredHere += 1;
        } else {
          skipped += 1;
        }
        continue;
      }
      seenSignatures.add(signature);
      const [restored] = await db
        .update(schema.messages)
        .set({ supersededAt: null })
        .where(
          and(
            eq(schema.messages.id, row.id),
            isNotNull(schema.messages.supersededAt),
            isNull(schema.messages.sourceKey),
          ),
        )
        .returning({ id: schema.messages.id });
      if (restored) {
        recoveredMessageIds.push(restored.id);
        recoveredHere += 1;
      } else {
        skipped += 1;
      }
    }
    if (recoveredHere > 0) {
      // 误报说明与误折行一一对应生成，恢复几条删几条，不动
      // 其他系统说明。
      const notes = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.senderType, "system"),
            eq(schema.messages.replyToId, question.id),
            eq(schema.messages.memberId, first.memberId),
            eq(schema.messages.content, MISFOLDED_LATE_NOTE),
          ),
        )
        .orderBy(asc(schema.messages.id))
        .limit(recoveredHere);
      if (notes.length > 0) {
        await db.delete(schema.messages).where(
          inArray(
            schema.messages.id,
            notes.map((note) => note.id),
          ),
        );
      }
      if (question.sessionId !== null) {
        await touchSession(ctx, question.sessionId).catch(() => undefined);
      }
    }
  }
  if (recoveredMessageIds.length > 0 || removedDuplicates > 0) {
    ctx.invalidateQueries();
  }
  return {
    recovered: recoveredMessageIds.length,
    recoveredMessageIds,
    removedDuplicates,
    skipped,
  };
}

// Poll Hub channels for replies to pending dispatches (plus late
// replies to timed-out / Hub-failed dispatches, plus follow-up
// messages of already-replied dispatches) and write each member's
// real reply back into its session. Returns how many replies
// landed. A pending dispatch older than 15 minutes with no reply
// is marked failed with an honest system note; a Hub system
// failure message settles it immediately instead.
// 返回 landed（本轮新入库回复数）与 awaiting（仍在等首条回复
// 的派发数）：syncHub 据此决定要不要跑重活尾巴（入站扫描/附件
// 补拉/媒体自愈），有在途时先保回流速度、重活 defer 到空闲轮。
async function syncHubReplies(
  ctx: Ctx,
): Promise<{ landed: number; awaiting: number }> {
  const db = ctx.db<typeof schema>();
  // pending + 认领超时（>3 分钟）的 processing + 7 天内可补拉的
  // 失败派发；hubMessageId=0 是派发占位行（还没发进 Hub），不
  // 参与拉回复。
  const staleClaimBefore = new Date(Date.now() - 3 * 60_000);
  const lateSince = new Date(Date.now() - 7 * 24 * 60 * 60_000);
  const pending = (
    await db
      .select()
      .from(schema.hubDispatches)
      .where(
        or(
          eq(schema.hubDispatches.status, "pending"),
          and(
            eq(schema.hubDispatches.status, "processing"),
            lt(schema.hubDispatches.updatedAt, staleClaimBefore),
          ),
          and(
            eq(schema.hubDispatches.status, "failed"),
            isNull(schema.hubDispatches.hubReplyMessageId),
            gt(schema.hubDispatches.createdAt, lateSince),
          ),
        ),
      )
      .orderBy(asc(schema.hubDispatches.id))
  ).filter(
    (row) =>
      row.hubMessageId > 0 &&
      (row.status !== "failed" || hubDispatchLateEligible(row)),
  );
  // 已回复但还没关门的派发继续跟随本轮后续消息（过程话之后
  // 的结论/附件）；历史 done 行 follow_up_closed_at 为空，首次
  // 同步补扫一轮、把被抢进 1v1 的结论搬回原会话后关门。
  const followUps = await db
    .select()
    .from(schema.hubDispatches)
    .where(
      and(
        eq(schema.hubDispatches.status, "done"),
        isNull(schema.hubDispatches.followUpClosedAt),
        gt(schema.hubDispatches.hubMessageId, 0),
        // 只跟随已绑首条回复的派发：绑定机制之前的历史 done
        // 行回复已由中转入库，补扫只会重复发旧回复（迁移 0027
        // 已把它们关门，这里再兜底）。
        gt(schema.hubDispatches.hubReplyMessageId, 0),
      ),
    )
    .orderBy(asc(schema.hubDispatches.id))
    .limit(60);
  // 回流提速分流（2026-12-20 实测回流中位 12.5s）：旧实现把
  // 在途、7 天内迟到失败、未关门跟随混在一个窗口里，从最旧
  // 一条的 hubMessageId 分页拉到频道尾，每秒一轮重复拉大窗口，
  // 单轮同步本身就跑十几秒，回复在 Hub 里好了也晚十几秒才
  // 显示。现在：在途派发每轮必查（窗口从其派发消息起，通常
  // 一页）；迟到失败最多每 15 秒扫一轮（原子认领节流）；跟随
  // 窗口从上次已补入的回复处起拉（见下方 windowStartOf），有
  // 在途时只跟最近 15 分钟内有动静的，老跟随空闲轮再扫。
  const awaiting = pending.filter((row) => row.status !== "failed");
  const lateFailed = pending.filter((row) => row.status === "failed");
  let includeLate = false;
  if (lateFailed.length > 0) {
    const [lateMark] = await db
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, "hub_late_scan_at"))
      .limit(1);
    const lateMarkAt = Number(lateMark?.value ?? 0) || 0;
    if (Date.now() - lateMarkAt > 15_000) {
      const claimValue = String(Date.now());
      if (lateMark) {
        const [claimed] = await db
          .update(schema.appMeta)
          .set({ value: claimValue })
          .where(
            and(
              eq(schema.appMeta.key, "hub_late_scan_at"),
              eq(schema.appMeta.value, lateMark.value),
            ),
          )
          .returning({ key: schema.appMeta.key });
        includeLate = Boolean(claimed);
      } else {
        const [claimed] = await db
          .insert(schema.appMeta)
          .values({ key: "hub_late_scan_at", value: claimValue })
          .onConflictDoNothing()
          .returning({ key: schema.appMeta.key });
        includeLate = Boolean(claimed);
      }
    }
  }
  const recentFollowUps =
    awaiting.length === 0
      ? followUps
      : followUps.filter(
          (row) =>
            Date.now() -
              Math.max(
                row.lastReplyAt?.getTime() ?? 0,
                row.updatedAt.getTime(),
              ) <
            15 * 60_000,
        );
  // 存量误折自愈（节流 10 分钟一次）：有在途派发时不跑，不占
  // 回流轮次；空闲轮照常清存量。
  if (awaiting.length === 0) {
    const [repairMark] = await db
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, "hub_followup_repair_at"))
      .limit(1);
    if (Date.now() - (Number(repairMark?.value ?? 0) || 0) > 10 * 60_000) {
      await db
        .insert(schema.appMeta)
        .values({ key: "hub_followup_repair_at", value: String(Date.now()) })
        .onConflictDoUpdate({
          target: schema.appMeta.key,
          set: { value: String(Date.now()) },
        })
        .catch(() => undefined);
      await repairMisFoldedHubFollowUps(ctx).catch(
        backgroundError("同轮后续误折恢复", { recovered: 0, recoveredMessageIds: [], removedDuplicates: 0, skipped: 0 }),
      );
    }
  }
  const workById = new Map<number, HubDispatchRow>();
  for (const row of [
    ...awaiting,
    ...(includeLate ? lateFailed : []),
    ...recentFollowUps,
  ]) {
    workById.set(row.id, row);
  }
  const work = [...workById.values()];
  if (work.length === 0) return { landed: 0, awaiting: awaiting.length };
  const [members, hubConfig] = await Promise.all([
    loadMembers(ctx),
    loadHubConfig(ctx),
  ]);
  const generalChannelId = hubConfig?.generalChannelId ?? null;
  const groupChannelIds = await loadHubGroupChannelIds(ctx, generalChannelId);
  let landed = 0;
  let changedAny = false;
  let settledFailures = 0;
  // 按频道分组、分页拉全窗口。
  const groups = new Map<number, typeof work>();
  for (const dispatch of work) {
    groups.set(dispatch.hubChannelId, [
      ...(groups.get(dispatch.hubChannelId) ?? []),
      dispatch,
    ]);
  }
  // 各频道并行拉窗口并处理：频道之间互不依赖（认领/划界都按
  // 频道内派发算），一位成员附件下载慢不拖住另一频道的回复
  // 落地。同频道内仍按派发顺序串行分配，防串话逻辑不变。
  await Promise.all([...groups].map(async ([channelId, group]) => {
    const sortedGroup = [...group].sort(
      (a, b) => a.hubMessageId - b.hubMessageId || a.id - b.id,
    );
    const first = sortedGroup[0];
    if (!first) return;
    // 窗口起点：等首条回复的从派发消息起；已回复跟随的从上次
    // 已补入的最后一条起（没有就从首条回复起）——已补入的不
    // 重拉、不逐条重查入库。划界仍靠 DB 里的下一条派发 +
    // claimedReplyIds + 窗口内真人/失败消息；首条回复之前的
    // 失败/真人消息不再作边界（首条已确证属于本轮，其后同轮
    // 结论不该被更早的失败消息关在门外）。
    const windowStartOf = (dispatch: HubDispatchRow): number =>
      dispatch.status === "done"
        ? Math.max(
            dispatch.hubLastReplyMessageId ?? 0,
            dispatch.hubReplyMessageId ?? 0,
            dispatch.hubMessageId,
          )
        : dispatch.hubMessageId;
    const afterId = Math.min(...sortedGroup.map(windowStartOf));
    const [items, channelDispatches] = await Promise.all([
      fetchHubChannelMessages(ctx, channelId, afterId),
      db
        .select()
        .from(schema.hubDispatches)
        .where(eq(schema.hubDispatches.hubChannelId, channelId)),
    ]);
    // 窗口是否拉到频道尾部（分页上限 20×100）：没拉全时不凭
    // 「没看到边界」关门，免得把窗口外的结论关在门外。
    const windowComplete = items.length < 2000;
    const maxItemId = items[items.length - 1]?.id ?? afterId;
    // 已被其他派发认领的 Hub 回复永不重复分配；同 agent 下一条
    // 派发的位置用来给迟到回复/失败消息划界防串话。
    const claimedReplyIds = new Set(
      channelDispatches
        .map((row) => row.hubReplyMessageId)
        .filter((id): id is number => id !== null),
    );
    const nextPromptIdOf = (dispatch: HubDispatchRow): number | null => {
      let next: number | null = null;
      for (const row of channelDispatches) {
        if (
          row.hubAgentId === dispatch.hubAgentId &&
          row.hubMessageId > dispatch.hubMessageId &&
          (next === null || row.hubMessageId < next)
        ) {
          next = row.hubMessageId;
        }
      }
      return next;
    };
    for (const dispatch of sortedGroup) {
      const member = members.find((row) => row.id === dispatch.memberId);
      if (!member) continue;
      // 已回复派发：只跟随本轮后续消息，补进原会话后按边界/
      // 静默关门；不重新结算、不重复派发。
      if (dispatch.status === "done") {
        const follow = await syncHubTurnFollowUps(ctx, {
          member,
          dispatch,
          items,
          channelDispatches,
          claimedReplyIds,
          generalChannelId,
          groupChannelIds,
          windowComplete,
          maxItemId,
        }).catch(() => null);
        if (follow) {
          landed += follow.landed;
          if (follow.changedAny) changedAny = true;
          const fieldsChanged =
            follow.lastReplyHubMessageId !==
              dispatch.hubLastReplyMessageId ||
            (follow.lastReplyAt?.getTime() ?? null) !==
              (dispatch.lastReplyAt?.getTime() ?? null);
          if (fieldsChanged || follow.closed || follow.attachmentFailures > 0) {
            await db
              .update(schema.hubDispatches)
              .set({
                hubLastReplyMessageId: follow.lastReplyHubMessageId,
                lastReplyAt: follow.lastReplyAt,
                followUpClosedAt: follow.closed ? new Date() : null,
                // 跟随附件没下全：清 attachmentsSyncedAt 让附件
                // 补拉按 hr..hl 精确重试（窗口截断后不再靠重扫
                // 已补入消息重试附件）。
                ...(follow.attachmentFailures > 0
                  ? { attachmentsSyncedAt: null }
                  : {}),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.hubDispatches.id, dispatch.id),
                  eq(schema.hubDispatches.status, "done"),
                  isNull(schema.hubDispatches.followUpClosedAt),
                ),
              )
              .catch(() => undefined);
          }
        }
        continue;
      }
      // 已回复守卫（2026-12-19 对账实证的串话/重复根源）：这位
      // 成员已经回复了这条问题（总管中转先入库、或旧派发回复
      // 先落地），这条派发就已结算——绝不再把频道里之后出现的
      // 同 agent 消息绑过来。实证：派发 9 的回复由中转入库后
      // 派发一直 pending，次日晚间把沙箱讨论的开场/短评/总结
      // 五条全绑进旧会话；早期回复也因此在会话里出现两份。
      // 结算为 done 并关门，候选消息留给它真正所属的派发/入站。
      const [alreadyReplied] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.replyToId, dispatch.userMessageId),
            eq(schema.messages.senderType, "member"),
            eq(schema.messages.memberId, dispatch.memberId),
            isNull(schema.messages.supersededAt),
          ),
        )
        .limit(1);
      if (alreadyReplied) {
        await db
          .update(schema.hubDispatches)
          .set({
            status: "done",
            error: null,
            followUpClosedAt: new Date(),
            attachmentsSyncedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.hubDispatches.id, dispatch.id),
              isNull(schema.hubDispatches.hubReplyMessageId),
              inArray(schema.hubDispatches.status, [
                "pending",
                "processing",
                "failed",
              ]),
            ),
          )
          .catch(() => undefined);
        continue;
      }
      // 认领残留回收：派发已被某次同步认领并绑定回复（hr 已
      // 写），但入库前中断——回复没进空间、认领又挡住其他同步
      // 重新分配。认领超时后把绑定的那条确切回复导入结算，
      // 不让它永久卡在 processing。
      if (
        dispatch.status === "processing" &&
        dispatch.hubReplyMessageId !== null
      ) {
        const boundItem = items.find(
          (item) => item.id === dispatch.hubReplyMessageId,
        );
        if (boundItem) {
          const imported = await importHubTurnMessage(
            ctx,
            member,
            { ...dispatch, status: "done" },
            boundItem,
          ).catch(() => null);
          if (imported?.messageId) {
            await db
              .update(schema.hubDispatches)
              .set({
                status: "done",
                error: null,
                hubLastReplyMessageId: boundItem.id,
                lastReplyAt: hubMessageTime(boundItem),
                firstReplyAt: dispatch.firstReplyAt ?? hubMessageTime(boundItem),
                landedAt: new Date(),
                attachmentsSyncedAt:
                  imported.attachmentFailures.length === 0
                    ? new Date()
                    : null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.hubDispatches.id, dispatch.id),
                  eq(schema.hubDispatches.status, "processing"),
                  eq(
                    schema.hubDispatches.hubReplyMessageId,
                    boundItem.id,
                  ),
                ),
              )
              .catch(() => undefined);
            landed += 1;
            changedAny = true;
          }
        }
        continue;
      }
      const isLate = dispatch.status === "failed";
      const nextPromptId = nextPromptIdOf(dispatch);
      const failure = hubFailureMessage(items, dispatch, nextPromptId);
      // 回复绑 dispatch：优先派发标记命中；否则严格游标分配——
      // 按派发顺序，每条 agent 回复只分给最早一条还没分到的
      // 同 agent 派发（且回复在该派发之后）。迟到补拉再加一道
      // 界：只认同 agent 下一条派发之前的回复，下一条派发的
      // 回复不会被上一条超时派发抢走串话。
      // 首条回复同样划界：单聊里真人已问新问题之后的那条回复
      // 是答新问题的，不抢给这条派发（派发标记命中除外）；主动
      // 推送/机器推送不是本轮回复。
      const firstReplyBoundaryId = hubTurnBoundaryId({
        items,
        dispatch,
        channelDispatches,
        generalChannelId,
        groupChannelIds,
        includeFailure: false,
      });
      const candidates = items.filter(
        (item) =>
          item.id > dispatch.hubMessageId &&
          item.sender_type === "agent" &&
          item.sender_id === dispatch.hubAgentId &&
          !claimedReplyIds.has(item.id) &&
          !item.meta?.proactive_push &&
          !isHubMachinePush(item.content) &&
          (item.content.trim().length > 0 ||
            hubAttachmentRefs(item).length > 0) &&
          (firstReplyBoundaryId === null ||
            item.id < firstReplyBoundaryId ||
            item.content.includes(`RT-DISPATCH-${dispatch.id}`)) &&
          (!isLate ||
            nextPromptId === null ||
            item.id < nextPromptId ||
            item.content.includes(`RT-DISPATCH-${dispatch.id}`)),
      );
      const markerReply = candidates.find((item) =>
        item.content.includes(`RT-DISPATCH-${dispatch.id}`),
      );
      const reply = markerReply ?? candidates[0];
      // Hub 已明确生成失败、且失败发生在候选回复之前：先按失败
      // 结算/记录，不把失败之后的消息（多半是下一条派发的回复
      // 或 Hub 里重试的新回复）抢过来；重试成功的回复会在下一
      // 轮同步按迟到补拉进来（仍受下一条派发划界保护）。
      if (failure && !markerReply && (!reply || failure.id < reply.id)) {
        const detail = hubFailureDetail(failure);
        const errorText = `Hub 回复失败：${detail}`.slice(0, 500);
        if ((dispatch.error ?? "") === errorText) continue;
        const [settled] = await db
          .update(schema.hubDispatches)
          .set({ status: "failed", error: errorText, updatedAt: new Date() })
          .where(
            and(
              eq(schema.hubDispatches.id, dispatch.id),
              isNull(schema.hubDispatches.hubReplyMessageId),
              or(
                eq(schema.hubDispatches.status, "pending"),
                and(
                  eq(schema.hubDispatches.status, "processing"),
                  eq(schema.hubDispatches.updatedAt, dispatch.updatedAt),
                ),
                and(
                  eq(schema.hubDispatches.status, "failed"),
                  eq(schema.hubDispatches.error, dispatch.error ?? ""),
                ),
              ),
            ),
          )
          .returning({ id: schema.hubDispatches.id });
        if (!settled) continue;
        settledFailures += 1;
        // 阶梯降级：这次派发用的档位从发送快照读，生成失败即
        // 降一档并标记为该成员新的可用上限（全文→精简→仅问
        // 题），自动重试与后续新发都用降后档位，不再把组装全
        // 文塞进已过载的底层会话。
        const [failedMessage] = await db
          .select({ contextSnapshot: schema.messages.contextSnapshot })
          .from(schema.messages)
          .where(eq(schema.messages.id, dispatch.userMessageId))
          .limit(1);
        const failedLevel = dispatchLevelOfSnapshot(
          failedMessage?.contextSnapshot ?? "",
          dispatch.memberId,
        );
        const nextLevel = Math.min(
          2,
          failedLevel + 1,
        ) as HubDispatchLevel;
        await markHubLevel(ctx, dispatch.memberId, nextLevel).catch(
          () => undefined,
        );
        // 瞬时生成失败（MuseDirectError 网络/代理等）自动降档
        // 重试：Hub 已明确这一轮失败、不会再有回复，重新派发
        // 与用户点「重新发送」完全等价，不会重复生成。护栏：
        // 同一条问题对该成员最多自动重试两次（阶梯两级），已
        // 到仅问题档还失败就停；用户已停止等待（isLate）、Hub
        // 单聊导入的问题、失败已过去太久（页面关了很久后才同
        // 步到）都不自动重试，尊重停止语义、不隔夜烧额度。
        let autoRetried = false;
        const transient =
          /MuseDirectError|网络|代理|超时|timeout|操作失败|temporar|unavailable|\b50[234]\b/i.test(
            detail,
          );
        if (
          !isLate &&
          transient &&
          member.enabled &&
          Date.now() - hubMessageTime(failure).getTime() < 10 * 60_000
        ) {
          const priorFailures = await db
            .select({ id: schema.hubDispatches.id })
            .from(schema.hubDispatches)
            .where(
              and(
                eq(schema.hubDispatches.userMessageId, dispatch.userMessageId),
                eq(schema.hubDispatches.memberId, dispatch.memberId),
                ne(schema.hubDispatches.id, dispatch.id),
                sql`${schema.hubDispatches.error} LIKE 'Hub 回复失败%'`,
              ),
            )
            .limit(2);
          const [userMessage] = await db
            .select({
              sourceKey: schema.messages.sourceKey,
              supersededAt: schema.messages.supersededAt,
            })
            .from(schema.messages)
            .where(eq(schema.messages.id, dispatch.userMessageId))
            .limit(1);
          if (
            priorFailures.length < 2 &&
            failedLevel < 2 &&
            userMessage &&
            userMessage.supersededAt === null &&
            !(userMessage.sourceKey ?? "").startsWith("hub-inbound:")
          ) {
            autoRetried = await redispatchMessage(ctx, {
              messageId: dispatch.userMessageId,
              onlyMemberIds: [dispatch.memberId],
              force: true,
            })
              .then((result) => result.hostStatus === "pending")
              .catch(() => false);
          }
        }
        // 自动重试会改走该成员的 DM 单聊频道（dispatchToHub 的
        // 粘性改道：#general 会话生成失败后同频道重试只会再
        // 失败），说明里说清换了通道，不让用户以为原地重试。
        const hubConfig = await loadHubConfig(ctx);
        const failedInGeneral =
          hubConfig?.generalChannelId != null &&
          dispatch.hubChannelId === hubConfig.generalChannelId;
        const reroutedToDm = autoRetried && failedInGeneral;
        await insertSystemNoteOnce(ctx, {
          sessionId: dispatch.sessionId,
          memberId: dispatch.memberId,
          content: hubFailureNote(
            member.name,
            detail,
            autoRetried
              ? nextLevel >= 2
                ? "已自动降为仅带当前问题重试，等回复中。"
                : reroutedToDm
                  ? "已自动改走他的单聊频道并精简上下文重试，等回复中。"
                  : "已自动精简上下文重试，等回复中。"
              : failedLevel >= 2
                ? "点「重新发送」再试（仍只带当前问题；若还失败，多半要去 Hub 后台重置他的会话）。"
                : failedInGeneral
                  ? "点「重新发送」再试（会改走他的单聊频道并降级上下文）。"
                  : "点「重新发送」再试（会降级上下文）。",
          ),
          replyToId: dispatch.userMessageId,
          sourceKey: `hub-failure:${dispatch.hubChannelId}:${failure.id}`,
        });
        if (!autoRetried) {
          await settleAfterDirectFailure(ctx, dispatch.userMessageId).catch(
            () => undefined,
          );
        }
        continue;
      }
      if (reply) claimedReplyIds.add(reply.id);
      if (reply) {
        // 原子认领这条派发：并发 syncHub（前端轮询+定时任务+
        // 回复落地推进）只有一个能入库同一回复，其余直接跳过。
        let claimedDispatch: { id: number } | undefined;
        try {
          [claimedDispatch] = await db
            .update(schema.hubDispatches)
            .set({
              status: "processing",
              hubReplyMessageId: reply.id,
              firstReplyAt: hubMessageTime(reply),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.hubDispatches.id, dispatch.id),
                isNull(schema.hubDispatches.hubReplyMessageId),
                or(
                  eq(schema.hubDispatches.status, "pending"),
                  and(
                    eq(schema.hubDispatches.status, "processing"),
                    eq(schema.hubDispatches.updatedAt, dispatch.updatedAt),
                  ),
                  and(
                    eq(schema.hubDispatches.status, "failed"),
                    eq(schema.hubDispatches.error, dispatch.error ?? ""),
                  ),
                ),
              ),
            )
            .returning({ id: schema.hubDispatches.id });
        } catch {
          // 唯一索引撞车：这条 Hub 回复已被另一派发认领。
          continue;
        }
        if (!claimedDispatch) continue;
        const refs = hubAttachmentRefs(reply);
        const { files, failures } =
          refs.length > 0
            ? await downloadHubAttachments(ctx, refs)
            : { files: [], failures: [] };
        const posted = await postSeatReply(ctx, member, {
          content: (
            files.length > 0
              ? stripHubMediaLinks(reply.content)
              : reply.content
          )
            .replace(/RT-DISPATCH-\d+/g, "")
            .trim(),
          replyToMessageId: dispatch.userMessageId,
          sessionId: dispatch.sessionId,
          files,
          durationMs: Math.max(
            0,
            hubMessageTime(reply).getTime() - dispatch.createdAt.getTime(),
          ),
          route: "hub",
          attachmentOrigin: "hub",
          sourceKey: `hub:${dispatch.hubChannelId}:${reply.id}`,
          executionId: dispatch.executionId ?? null,
          revision: dispatch.messageRevision ?? null,
          trustedDispatch: true,
        });
        // 迟到/历史回复按 Hub 里的真实时间显示，不冒充刚收到。
        const replyTime = hubMessageTime(reply);
        if (Date.now() - replyTime.getTime() > 5 * 60_000) {
          await db
            .update(schema.messages)
            .set({ createdAt: replyTime })
            .where(eq(schema.messages.id, posted.messageId))
            .catch(() => undefined);
        }
        // 记住该成员的可用上限：降档派发成功就刷新档位标记，
        // 后续直接用该档；全文试探成功则清回全文档。
        const [doneMessage] = await db
          .select({ contextSnapshot: schema.messages.contextSnapshot })
          .from(schema.messages)
          .where(eq(schema.messages.id, dispatch.userMessageId))
          .limit(1);
        await markHubLevel(
          ctx,
          dispatch.memberId,
          dispatchLevelOfSnapshot(
            doneMessage?.contextSnapshot ?? "",
            dispatch.memberId,
          ),
        ).catch(() => undefined);
        await db
          .update(schema.hubDispatches)
          .set({
            status: "done",
            // Leave unstamped when a download failed so the backfill
            // pass retries it instead of losing the file.
            attachmentsSyncedAt: failures.length === 0 ? new Date() : null,
            landedAt: new Date(),
            error:
              failures.length > 0
                ? `附件补拉失败：${failures.join("、")}`
                : null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.hubDispatches.id, dispatch.id),
              eq(schema.hubDispatches.status, "processing"),
            ),
          );
        if (isLate) {
          await db.insert(schema.messages).values({
            sessionId: dispatch.sessionId,
            senderType: "system",
            memberId: dispatch.memberId,
            senderName: "系统",
            content: `${member.name} 的迟到回复已补进这里（之前${(dispatch.error ?? "").startsWith("Hub 回复失败") ? " Hub 生成失败、后来重试成功" : (dispatch.error ?? "").includes("表态") ? "表态超时没等到" : "超时没等到"}）。`,
            targetMemberIds: "[]",
            hostStatus: null,
            replyToId: dispatch.userMessageId,
          });
        }
        if (failures.length > 0) {
          await db.insert(schema.messages).values({
            sessionId: dispatch.sessionId,
            senderType: "system",
            memberId: dispatch.memberId,
            senderName: "系统",
            content: `${member.name} 回复里的附件暂时没能从 Hub 同步过来：${failures.join("、")}。空间会自动补拉，补上后会显示在回复下方。`,
            targetMemberIds: "[]",
            hostStatus: null,
            replyToId: dispatch.userMessageId,
          });
        }
        // 同一轮已到的后续消息（过程话之后的结论/附件）同批
        // 补入；还没到的由后续同步跟随补入，派发不关门。
        const follow = await syncHubTurnFollowUps(ctx, {
          member,
          dispatch: {
            ...dispatch,
            status: "done",
            hubReplyMessageId: reply.id,
          },
          items,
          channelDispatches,
          claimedReplyIds,
          generalChannelId,
          windowComplete,
          maxItemId,
        }).catch(() => null);
        if (follow) {
          landed += follow.landed;
          if (follow.changedAny) changedAny = true;
          await db
            .update(schema.hubDispatches)
            .set({
              hubLastReplyMessageId: follow.lastReplyHubMessageId,
              lastReplyAt: follow.lastReplyAt,
              followUpClosedAt: follow.closed ? new Date() : null,
              ...(follow.attachmentFailures > 0
                ? { attachmentsSyncedAt: null }
                : {}),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.hubDispatches.id, dispatch.id),
                eq(schema.hubDispatches.status, "done"),
              ),
            )
            .catch(() => undefined);
        }
        landed += 1;
      } else if (
        !isLate &&
        Date.now() - dispatch.createdAt.getTime() > 15 * 60_000
      ) {
        const [timedOut] = await db
          .update(schema.hubDispatches)
          .set({ status: "failed", error: "超过 15 分钟没等到回复", updatedAt: new Date() })
          .where(
            and(
              eq(schema.hubDispatches.id, dispatch.id),
              or(
                eq(schema.hubDispatches.status, "pending"),
                and(
                  eq(schema.hubDispatches.status, "processing"),
                  eq(schema.hubDispatches.updatedAt, dispatch.updatedAt),
                ),
              ),
            ),
          )
          .returning({ id: schema.hubDispatches.id });
        if (!timedOut) continue;
        settledFailures += 1;
        await insertSystemNoteOnce(ctx, {
          sessionId: dispatch.sessionId,
          memberId: dispatch.memberId,
          content: `${member.name} 超过 15 分钟还没回复（已送达 Hub，可能对方忙或登录过期），点「重新发送」再试；迟到回复会自动补进。`,
          replyToId: dispatch.userMessageId,
          sourceKey: `hub-timeout:${dispatch.id}`,
        });
        // 只有全部目标都终态/已回复时才把整条标 failed，
        // 其他成员还在等时保持 processing 不误杀结算。
        await settleAfterDirectFailure(ctx, dispatch.userMessageId).catch(
          () => undefined,
        );
      }
    }
  }));
  if (settledFailures > 0) {
    // 失败结算立刻推进流水线/讨论（停链、表态计票），不等下一轮。
    await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
    await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
  }
  if (landed > 0 || settledFailures > 0 || changedAny) {
    ctx.invalidateQueries();
  }
  return { landed, awaiting: awaiting.length };
}

// 成员的 1v1 会话（Hub 单聊往来同步的落点）：已有复用，没有
// 新建并留一条来源说明。单聊会话不占左侧会话列表（Wang
// 2026-12-19：自动同步多出一个会话嫌多）——新建即归档隐藏，
// 已有也不再因新往来取消归档；内容保留，从成员页「1v1 单聊」
// 进，成员行有未读点提示新推送。
async function ensureDirectSessionForMember(
  ctx: Ctx,
  member: MemberRow,
): Promise<{ sessionId: number; created: boolean }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.directMemberId, member.id))
    .orderBy(asc(schema.sessions.archivedAt), asc(schema.sessions.id))
    .limit(1);
  if (existing) {
    return { sessionId: existing.id, created: false };
  }
  // direct_member_id 部分唯一索引兜底并发：撞车时回查复用
  // 对方刚建的单聊，不建出两个 1v1 会话分流往来。
  const [created] = await db
    .insert(schema.sessions)
    .values({
      title: `1v1 · ${vendorName(member)}`,
      directMemberId: member.id,
      archivedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning();
  if (!created) {
    const [raced] = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.directMemberId, member.id))
      .orderBy(asc(schema.sessions.id))
      .limit(1);
    if (raced) return { sessionId: raced.id, created: false };
    throw new Error("单聊会话没能创建");
  }
  await db.insert(schema.messages).values({
    sessionId: created.id,
    senderType: "system",
    memberId: member.id,
    senderName: "系统",
    content: `这是与 ${member.name} 的单聊会话：你在 Hub 里直接和他的往来、以及他主动推送的消息，会自动同步到这里；在空间里发消息也会直达他。单聊不占左侧会话列表，从成员页「1v1 单聊」进来。`,
    targetMemberIds: "[]",
    hostStatus: null,
    replyToId: null,
  });
  return { sessionId: created.id, created: true };
}

// Hub 单聊入站同步：Wang 在 Hub 网站/单聊频道里直接问成员、或
// 成员主动推送（如执行三号整理好的测试表），空间此前完全接收
// 不到——同步只认空间自己派发的回复。现在按频道游标（app_meta）
// 把单聊往来补进该成员的 1v1 会话：
// - Wang 的提问导入为用户消息并建派发行，回复走与空间派发完全
//   相同的绑定/失败/迟到逻辑落回这条提问下；
// - 成员主动推送（无对应提问）直接以成员身份导入，带附件；
// - 空间派发的组装消息（带派发标记）跳过，不重复；
// - 定时任务触发通知这类机器推送不导入（总管单聊里每分钟一条），
//   总管的主动推送也不导入（属于主聊天，空间已有审批面板）；
// - source_key 幂等 + 游标只前进，重复同步不重复入库。
// 群聊频道不做入站导入：那里没有唯一对应会话，硬塞会串话；
// 群聊里空间派发的回复仍由 syncHubReplies 绑定拉回。
async function syncHubInbound(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  // 节流：前端有等待时每 2 秒 syncHub 一次，入站扫描（成员+
  // 频道+各单聊）最多每 20 秒跑一次，主动推送晚到十几秒无妨；
  // 已导入提问的回复仍由 syncHubReplies 高频拉取。先落时间戳
  // 认领，并发同步只有一个真正扫描。
  const [lastRun] = await db
    .select()
    .from(schema.appMeta)
    .where(eq(schema.appMeta.key, "hub_inbound_last_at"))
    .limit(1);
  const lastRunAt = Number.parseInt(lastRun?.value ?? "0", 10) || 0;
  if (Date.now() - lastRunAt < 20_000) return 0;
  // 原子认领：条件更新旧时间戳，并发同步只有一个能推进它，
  // 其余直接返回，不重复扫描同一批单聊。
  const claimValue = String(Date.now());
  if (lastRun) {
    const [claimed] = await db
      .update(schema.appMeta)
      .set({ value: claimValue })
      .where(
        and(
          eq(schema.appMeta.key, "hub_inbound_last_at"),
          eq(schema.appMeta.value, lastRun.value),
        ),
      )
      .returning({ key: schema.appMeta.key });
    if (!claimed) return 0;
  } else {
    const [claimed] = await db
      .insert(schema.appMeta)
      .values({ key: "hub_inbound_last_at", value: claimValue })
      .onConflictDoNothing()
      .returning({ key: schema.appMeta.key });
    if (!claimed) return 0;
  }
  const agents = await listHubAgents(ctx);
  // 新成员先入座再同步单聊，全部未同步往来一并补进来。
  const members = await ensureHubExecutorSeats(ctx, agents);
  const config = await loadHubConfig(ctx);
  const adminUsername = config?.username || "admin";
  const userSeat = members.find((row) => row.kind === "user");
  const channelsPage = await hubCall<{ items: HubChannel[] }>(
    ctx,
    "/api/channels?page=1&page_size=100",
    {},
    "读取 Hub 频道",
  );
  let landed = 0;
  for (const channel of channelsPage.items ?? []) {
    if (channel.channel_type !== "dm" || channel.dm_agent_id === null) {
      continue;
    }
    const agent = agents.find((row) => row.id === channel.dm_agent_id);
    if (!agent || isHubAdminAgent(agent, adminUsername)) continue;
    const member = matchSeatForAgent(members, agent);
    if (!member || member.hidden) continue;
    const cursorKey = `hub_inbound_cursor:${channel.id}`;
    const [cursorRow] = await db
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, cursorKey))
      .limit(1);
    const cursor = Number.parseInt(cursorRow?.value ?? "0", 10) || 0;
    const items = await fetchHubChannelMessages(ctx, channel.id, cursor);
    if (items.length === 0) continue;
    const channelDispatches = await db
      .select()
      .from(schema.hubDispatches)
      .where(eq(schema.hubDispatches.hubChannelId, channel.id));
    const dispatchPromptIds = new Set(
      channelDispatches.map((row) => row.hubMessageId),
    );
    let sessionId: number | null = null;
    const ensureSession = async (): Promise<number> => {
      if (sessionId === null) {
        sessionId = (await ensureDirectSessionForMember(ctx, member)).sessionId;
      }
      return sessionId;
    };
    let processedUpTo = cursor;
    let imported = 0;
    const agentItems: HubMessage[] = [];
    // 第一遍：导入 Wang 的提问（建派发行），成员消息先攒着。
    // 历史往来问答交错：提问后紧跟成员回复时立刻拉回复落地，
    // 会话里保持一问一答的顺序，不把全部提问堆在回复前面。
    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
      const item = items[itemIndex];
      if (!item) continue;
      if (imported >= 100) break;
      processedUpTo = item.id;
      if (item.sender_type === "agent" && item.sender_id === agent.id) {
        agentItems.push(item);
        continue;
      }
      if (item.sender_type !== "human") continue;
      if (dispatchPromptIds.has(item.id)) continue;
      const content = item.content.trim();
      if (
        content.includes("RT-DISPATCH-") ||
        content.includes("圆桌空间派发")
      ) {
        continue;
      }
      const refs = hubAttachmentRefs(item);
      if (!content && refs.length === 0) continue;
      const targetSessionId = await ensureSession();
      const sourceKey = `hub-inbound:${channel.id}:${item.id}`;
      const [existingMessage] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.sourceKey, sourceKey))
        .limit(1);
      let userMessageId = existingMessage?.id ?? null;
      if (userMessageId === null) {
        const [inserted] = await db
          .insert(schema.messages)
          .values({
            sessionId: targetSessionId,
            senderType: "user",
            memberId: userSeat?.id ?? null,
            senderName: userSeat?.name ?? "Wang",
            content: content || "（在 Hub 单聊里发了一个附件）",
            targetMemberIds: JSON.stringify([member.id]),
            hostStatus: "processing",
            replyToId: null,
            sourceKey,
            createdAt: hubMessageTime(item),
          })
          .onConflictDoNothing()
          .returning({ id: schema.messages.id });
        if (inserted) {
          userMessageId = inserted.id;
          imported += 1;
          landed += 1;
        } else {
          const [raced] = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.sourceKey, sourceKey))
            .limit(1);
          userMessageId = raced?.id ?? null;
        }
      }
      if (userMessageId === null) continue;
      // 提问带的附件一并同步进来绑到这条消息；下载/保存失败
      // 如实留说明，不静默丢附件（游标会越过这条，不说明就
      // 没人知道少了文件）。
      if (refs.length > 0 && !existingMessage) {
        const { files, failures } = await downloadHubAttachments(ctx, refs);
        for (const file of files) {
          const stored = await storeReplyAttachment(ctx, {
            sessionId: targetSessionId,
            messageId: userMessageId,
            dataBase64: file.dataBase64,
          bytes: file.bytes,
            filename: file.filename,
            mimeType: file.mimeType,
            origin: "hub",
          }).catch(() => null);
          if (stored === null) failures.push(`${file.filename}（保存失败）`);
        }
        if (failures.length > 0) {
          await insertSystemNoteOnce(ctx, {
            sessionId: targetSessionId,
            memberId: member.id,
            content: `你在 Hub 单聊里发的附件暂时没能同步过来：${failures.join("、")}。原文件还在 Hub 里。`,
            replyToId: userMessageId,
            sourceKey: `hub-inbound-attach-fail:${channel.id}:${item.id}`,
          }).catch(() => false);
        }
      }
      const hasDispatch = channelDispatches.some(
        (row) => row.userMessageId === userMessageId,
      );
      if (!hasDispatch) {
        const hubTime = hubMessageTime(item);
        await db
          .insert(schema.hubDispatches)
          .values({
            userMessageId,
            sessionId: targetSessionId,
            memberId: member.id,
            hubAgentId: agent.id,
            hubChannelId: channel.id,
            hubMessageId: item.id,
            status: "pending",
            createdAt: hubTime,
            updatedAt: hubTime,
          })
          .catch(() => undefined);
        dispatchPromptIds.add(item.id);
      }
      await touchSession(ctx, targetSessionId);
      const nextItem = items[itemIndex + 1];
      if (
        nextItem &&
        nextItem.sender_type === "agent" &&
        nextItem.sender_id === agent.id
      ) {
        landed += (await syncHubReplies(ctx).catch(backgroundError("Hub 回复同步", { landed: 0, awaiting: 0 }))).landed;
      }
    }
    // 提问的回复走统一派发拉取（绑定/失败/迟到同一套逻辑）。
    if (imported > 0) {
      landed += (await syncHubReplies(ctx).catch(backgroundError("Hub 回复同步", { landed: 0, awaiting: 0 }))).landed;
    }
    // 第二遍：没被派发绑定的成员消息 = 主动推送，直接导入。
    if (agentItems.length > 0) {
      const freshDispatches = await db
        .select()
        .from(schema.hubDispatches)
        .where(eq(schema.hubDispatches.hubChannelId, channel.id));
      const claimedReplyIds = new Set(
        freshDispatches
          .map((row) => row.hubReplyMessageId)
          .filter((id): id is number => id !== null),
      );
      // 群聊派发改走 DM 后（成员 #general 会话生成失败的粘性
      // 改道），派发回复也落在这个单聊频道里：它绑派发回原
      // 群聊会话，不能被这里当主动推送抢先导入 1v1。一轮多条
      // 同理：过程话之后的结论也属于派发那一轮，留给
      // syncHubReplies 跟随补入原会话（2026-12-19 实证结论被
      // 这里抢进 1v1、原会话只剩过程话）。预留必须划界：只留
      // 派发边界（同 agent 下一条派发/真人新消息）之内的消息，
      // 旧失败派发不能把边界外的消息永久卡住游标（实证一条
      // 回复被卡、游标停在它前一条）。已入库的不再预留。
      const reservedDispatches = freshDispatches.filter(
        (row) =>
          row.hubMessageId > 0 &&
          ((row.hubReplyMessageId === null &&
            (row.status === "pending" ||
              row.status === "processing" ||
              hubDispatchLateEligible(row))) ||
            (row.status === "done" && row.followUpClosedAt === null)),
      );
      // 叫停/改题的派发回复按语义丢弃：直接跳过且游标照常
      // 越过，不被当主动推送塞进 1v1，也不卡住游标。
      const discardedDispatches = freshDispatches.filter((row) =>
        hubDispatchDiscarded(row),
      );
      for (const item of agentItems) {
        if (claimedReplyIds.has(item.id)) continue;
        const content = item.content.trim();
        const refs = hubAttachmentRefs(item);
        if (!content && refs.length === 0) continue;
        // 定时任务触发通知、Sentinel 审批推送是机器推送，不进
        // 会话（审批在指挥台审批中心已有镜像）。
        if (isHubMachinePush(content)) continue;
        // 总管的主动推送属于主聊天，空间不重复收。
        if (member.isHost && item.meta?.proactive_push) continue;
        const sourceKey = `hub:${channel.id}:${item.id}`;
        const [existingMessage] = await db
          .select({ id: schema.messages.id })
          .from(schema.messages)
          .where(eq(schema.messages.sourceKey, sourceKey))
          .limit(1);
        if (existingMessage) continue;
        const belongsToTurn = (row: HubDispatchRow): boolean => {
          if (row.hubMessageId >= item.id) return false;
          const boundaryId = hubTurnBoundaryId({
            items,
            dispatch: row,
            channelDispatches: freshDispatches,
            generalChannelId: config?.generalChannelId ?? null,
            includeFailure: false,
          });
          return boundaryId === null || item.id < boundaryId;
        };
        if (
          !item.meta?.proactive_push &&
          discardedDispatches.some(belongsToTurn)
        ) {
          continue;
        }
        const reservedForDispatch =
          !item.meta?.proactive_push &&
          Date.now() - hubMessageTime(item).getTime() <
            7 * 24 * 60 * 60_000 &&
          reservedDispatches.some(belongsToTurn);
        if (reservedForDispatch) {
          processedUpTo = Math.min(processedUpTo, item.id - 1);
          continue;
        }
        const targetSessionId = await ensureSession();
        const { files, failures } =
          refs.length > 0
            ? await downloadHubAttachments(ctx, refs)
            : { files: [], failures: [] };
        const posted = await postSeatReply(ctx, member, {
          content: (
            files.length > 0 ? stripHubMediaLinks(item.content) : item.content
          )
            .replace(/RT-DISPATCH-\d+/g, "")
            .trim(),
          replyToMessageId: null,
          sessionId: targetSessionId,
          files,
          route: "hub",
          attachmentOrigin: "hub",
          sourceKey,
        });
        const itemTime = hubMessageTime(item);
        if (Date.now() - itemTime.getTime() > 5 * 60_000) {
          await db
            .update(schema.messages)
            .set({ createdAt: itemTime })
            .where(eq(schema.messages.id, posted.messageId))
            .catch(() => undefined);
        }
        if (failures.length > 0) {
          await db.insert(schema.messages).values({
            sessionId: targetSessionId,
            senderType: "system",
            memberId: member.id,
            senderName: "系统",
            content: `${member.name} 推送消息里的附件暂时没能从 Hub 同步过来：${failures.join("、")}。`,
            targetMemberIds: "[]",
            hostStatus: null,
            replyToId: null,
          });
        }
        imported += 1;
        landed += 1;
      }
    }
    if (processedUpTo > cursor) {
      await db
        .insert(schema.appMeta)
        .values({ key: cursorKey, value: String(processedUpTo) })
        .onConflictDoUpdate({
          target: schema.appMeta.key,
          set: { value: String(processedUpTo) },
        });
    }
  }
  if (landed > 0) ctx.invalidateQueries();
  return landed;
}

// ---- API 直连 -------------------------------------------------------
// Seats with a saved API key are called directly by this backend:
// sendMessage records one direct_dispatches row per seat and returns
// immediately; the client's waiting poll triggers syncDirect, which
// claims pending rows and calls every seat in parallel — whoever
// answers first is posted first, no manager round-trip, no waiting for
// the slowest. Thinking stays ON with reasoning effort high by default
// (per-seat setting); speed comes from direct + parallel + fast
// polling, not from dumber answers. A failure is written honestly into
// the session and the user can one-click re-route via the manager.

type DirectDispatchRow = typeof schema.directDispatches.$inferSelect;

class DirectError extends Error {}

function scrubSecret(text: string, secret: string | null): string {
  if (!secret) return text;
  return text.split(secret).join("***");
}

async function apiHttpCall(
  ctx: Ctx,
  args: {
    url: string;
    method: "GET" | "POST";
    apiKey: string | null;
    body?: unknown;
    timeoutMs: number;
    allowedHost?: string | null;
    headers?: Record<string, string>;
    allowCrossHostRedirect?: boolean;
  },
): Promise<{
  status: number;
  contentType: string;
  bodyText: string;
  bodyBase64: string | null;
}> {
  try {
    return await ctx.executePrivileged(privileged.apiHttp, {
      url: args.url,
      method: args.method,
      apiKey: args.apiKey,
      bodyJson: args.body === undefined ? null : JSON.stringify(args.body),
      timeoutMs: args.timeoutMs,
      allowedHost: args.allowedHost ?? null,
      allowPrivateDns: false,
      // Every caller of apiHttpCall is an API-direct path (save-key
      // probe, text whole-response fallback after streaming, both
      // image seats, generated-image fetch): all of them get the
      // fake-IP DNS allowance (198.18/15 etc.), not just the probe.
      // True private ranges stay refused in the privileged handler
      // and the allowedHost pin above is unchanged.
      allowFakeIpDns: true,
      headersJson: args.headers ? JSON.stringify(args.headers) : null,
      allowCrossHostRedirect: args.allowCrossHostRedirect ?? false,
    });
  } catch (error) {
    const rawCause =
      error instanceof Error
        ? scrubSecret(error.message, args.apiKey).slice(0, 200)
        : "";
    // 内部通道未声明是程序问题、不是网络问题：翻译成人话再回喂
    // 模型/显示给用户，不让英文内部错误原样出现在回复里。
    const cause = rawCause.includes("was not declared by this action")
      ? "空间内部网络通道未就绪（程序问题，不是接口或 Key 的问题）"
      : rawCause;
    throw new DirectError(
      `连不上接口 ${safeHost(args.url)}${cause ? `（${cause}）` : ""}`,
    );
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "接口地址";
  }
}

function apiErrorDetail(
  status: number,
  bodyText: string,
  secret: string | null,
): string {
  let detail = "";
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const errorField = record.error;
      if (errorField && typeof errorField === "object") {
        const message = (errorField as Record<string, unknown>).message;
        if (typeof message === "string") detail = message;
      } else if (typeof errorField === "string") {
        detail = errorField;
      }
      if (!detail && typeof record.message === "string") {
        detail = record.message;
      }
      if (!detail && typeof record.detail === "string") {
        detail = record.detail;
      }
    }
  } catch {
    detail = bodyText.slice(0, 200);
  }
  detail = scrubSecret(detail.trim(), secret).slice(0, 300);
  const hint =
    status === 401 || status === 403
      ? "（Key 可能不对，或这个 Key 没有该模型的权限）"
      : status === 402
        ? "（余额不足）"
        : status === 429
          ? "（限流或通道繁忙，稍后再试）"
          : "";
  return `接口返回 ${status}${detail ? `：${detail}` : ""}${hint}`;
}

function endpointHostOf(member: MemberRow): string | null {
  try {
    return new URL(normalizeEndpoint(member.endpointUrl)).hostname;
  } catch {
    return null;
  }
}

function chatCompletionsUrl(member: MemberRow): string {
  const base = normalizeEndpoint(member.endpointUrl);
  if (base.endsWith("/chat/completions")) return base;
  return `${base}/chat/completions`;
}

function modelsUrl(member: MemberRow): string {
  const base = normalizeEndpoint(member.endpointUrl);
  if (base.endsWith("/v1beta")) {
    return `${base.slice(0, -"/v1beta".length)}/v1/models`;
  }
  if (base.endsWith("/chat/completions")) {
    return `${base.slice(0, -"/chat/completions".length)}/models`;
  }
  return `${base}/models`;
}

// Reasoning defaults: thinking ON, effort high (the user's correction —
// never trade reasoning for speed by default). "low" is the explicit
// fast option in settings. Seats that reject an optional parameter get
// one retry without it, so an unsupported knob never fails the call.
function reasoningParams(member: MemberRow): Record<string, unknown> {
  const effort = member.apiReasoningEffort;
  if (effort === "low") {
    return { thinking: { type: "disabled" }, reasoning_effort: "low" };
  }
  return { thinking: { type: "enabled" }, reasoning_effort: effort };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// 视觉支持标注：已知支持（Gemini / OpenAI 文本座位、Muse）、已知
// 不支持（DeepSeek 文本 API 无视觉输入）、未知（GLM 等，先按多模态
// 发送，被接口拒绝时降级并在文本里如实标注没送达）。
type VisionSupport = "yes" | "no" | "unknown";

function visionSupportOf(member: {
  providerType: string;
  name: string;
  modelName: string;
}): VisionSupport {
  if (member.providerType === "muse") return "yes";
  if (member.providerType === "gemini") return "yes";
  const name = member.name.toLowerCase();
  const model = member.modelName.toLowerCase();
  if (name.includes("deepseek") || model.startsWith("deepseek")) return "no";
  if (name.includes("openai") || model.startsWith("gpt-")) return "yes";
  return "unknown";
}

// Image attachment bytes for multimodal chat / image reference.
// ctx.blobs.getUrl returns a document-relative "./blobs/<key>" URL the
// worker cannot fetch (proven: fetch throws "URL is invalid"), which
// silently emptied every image_url block and members honestly said
// they could not see the picture. Bytes now come from the privileged
// blobRead handler reading this space's own blob storage; an absolute
// https URL (none today) remains a fallback.
async function fetchAttachmentImage(
  ctx: Ctx,
  attachment: AttachmentInfo,
): Promise<{ dataBase64: string; mimeType: string } | null> {
  if (attachment.kind !== "image" || attachment.sizeBytes > 6 * 1024 * 1024) {
    return null;
  }
  try {
    const result = await ctx.executePrivileged(privileged.blobRead, {
      spaceDir: ctx.spaceDir,
      blobKey: attachment.blobKey,
      expectedSize: attachment.sizeBytes,
      expectedMtimeMs: attachment.createdAt
        ? new Date(attachment.createdAt).getTime()
        : 0,
      maxBytes: 6 * 1024 * 1024,
      offset: 0,
      length: 0,
    });
    if (result.ok && result.dataBase64) {
      return {
        dataBase64: result.dataBase64,
        mimeType: attachment.mimeType || "image/png",
      };
    }
  } catch {
    // Fall through to the URL attempt / honest placeholder.
  }
  // URL 兜底只放行 https、拒绝重定向（防 SSRF 跳转到内网），
  // 且流式限大小读取：超 6MB 立即中止，不先把整个响应读进内存。
  if (!/^https:\/\//i.test(attachment.url)) return null;
  try {
    const response = await fetch(attachment.url, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.body) return null;
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > 6 * 1024 * 1024) {
      await response.body.cancel().catch(() => undefined);
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 6 * 1024 * 1024) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (bytes.length === 0) return null;
    return {
      dataBase64: bytesToBase64(bytes),
      mimeType: attachment.mimeType || "image/png",
    };
  } catch {
    return null;
  }
}

function contentTextOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (part && typeof part === "object") {
          const text = (part as Record<string, unknown>).text;
          if (typeof text === "string") return text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

type UsageInfo = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
};

function usageOf(raw: unknown): UsageInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const num = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        return Math.round(value);
      }
    }
    return null;
  };
  const input = num("prompt_tokens", "input_tokens", "promptTokenCount");
  const output = num(
    "completion_tokens",
    "output_tokens",
    "candidatesTokenCount",
  );
  const total = num("total_tokens", "totalTokenCount");
  if (input === null && output === null && total === null) return null;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens:
      total ?? (input !== null && output !== null ? input + output : null),
  };
}

type ChatResult = {
  content: string;
  reasoning: string;
  usage: UsageInfo | null;
  // 工具调用轨迹（开启联网/工具时）：每一步调了什么、结果摘要、
  // 耗时；usage 已累计全部工具轮次。degradedNote 非空表示通道
  // 不支持 function calling、已降级先搜后答并如实标注。
  toolTrace?: ToolStep[];
  degradedNote?: string;
};

function deltaParts(parsed: unknown): {
  content: string;
  reasoning: string;
  usage: UsageInfo | null;
} {
  const record = (parsed ?? {}) as Record<string, unknown>;
  const choices = record.choices as unknown[] | undefined;
  const first = Array.isArray(choices) ? choices[0] : undefined;
  const delta = (first as { delta?: Record<string, unknown> })?.delta;
  const message = (first as { message?: Record<string, unknown> })?.message;
  const source = delta ?? message ?? {};
  return {
    content: contentTextOf(source.content),
    reasoning:
      contentTextOf(source.reasoning_content) ||
      contentTextOf(source.reasoning) ||
      contentTextOf(source.thinking),
    usage: usageOf(record.usage ?? record.usageMetadata),
  };
}

function parseChatResponse(
  bodyText: string,
  contentType: string,
  secret: string | null,
): ChatResult {
  const looksSse =
    contentType.includes("text/event-stream") ||
    bodyText.trimStart().startsWith("data:");
  if (looksSse) {
    let content = "";
    let reasoning = "";
    let usage: UsageInfo | null = null;
    for (const line of bodyText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parts = deltaParts(JSON.parse(payload));
        content += parts.content;
        reasoning += parts.reasoning;
        if (parts.usage) usage = parts.usage;
      } catch {
        // Keep-alive / partial lines are not content.
      }
    }
    return { content: content.trim(), reasoning: reasoning.trim(), usage };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new DirectError(
      `接口返回了看不懂的内容：${scrubSecret(bodyText.slice(0, 200), secret)}`,
    );
  }
  const parts = deltaParts(parsed);
  const content = parts.content.trim();
  if (!content) {
    const choices = (parsed as { choices?: unknown[] })?.choices;
    const first = Array.isArray(choices) ? choices[0] : undefined;
    const finish = (first as { finish_reason?: unknown })?.finish_reason;
    throw new DirectError(
      `模型没有返回正文${typeof finish === "string" && finish ? `（finish_reason: ${finish}）` : ""}，可能是思考占满了输出或被内容策略拦截`,
    );
  }
  return { content, reasoning: parts.reasoning.trim(), usage: parts.usage };
}


// ---- 智能体工具层（Codex 式 tool calling） --------------------------
// 注册表与循环驱动在 agentTools.ts；这里是真实执行：web_search
// （Tavily/Brave，Key 在指挥台填、legacy 加密保存、只发往搜索
// 服务域名）、fetch_url（https 公开网页，SSRF 防护同 apiHttp：
// 私网 DNS 拒绝、跨域重定向逐跳验 DNS 且无 Key 才放行）、
// current_time、search_session_history（查本会话旧消息原文，
// 与 [[回读:#id]] 合并）。全部只读；工具失败返回文本给模型
// 换个查法，不中断循环，更不假装查到。

type ToolConfigRow = typeof schema.toolConfig.$inferSelect;

async function loadToolConfig(ctx: Ctx): Promise<ToolConfigRow | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.toolConfig)
    .where(eq(schema.toolConfig.id, 1))
    .limit(1);
  return row ?? null;
}

async function toolConfigStatus(ctx: Ctx): Promise<{
  searchProvider: "" | "tavily" | "brave";
  searchKeySaved: boolean;
  searchLastOkAt: string | null;
  searchLastError: string | null;
}> {
  const row = await loadToolConfig(ctx).catch(() => null);
  return {
    searchProvider: row?.searchProvider ?? "",
    searchKeySaved: Boolean(row?.searchKeyCipher),
    searchLastOkAt: row?.searchLastOkAt
      ? row.searchLastOkAt.toISOString()
      : null,
    searchLastError: row?.searchLastError ?? null,
  };
}

async function searchConfigured(ctx: Ctx): Promise<boolean> {
  const row = await loadToolConfig(ctx).catch(() => null);
  return Boolean(row?.searchProvider && row.searchKeyCipher);
}

// 真正执行一次联网搜索；没填 Key / Key 解不开 / 服务报错都抛
// DirectError 带人话原因，调用方决定是回喂模型还是降级标注。
async function runWebSearch(
  ctx: Ctx,
  query: string,
  maxResults: number,
  override?: { provider: "tavily" | "brave"; apiKey: string },
): Promise<string> {
  let provider: "tavily" | "brave";
  let apiKey: string;
  if (override) {
    provider = override.provider;
    apiKey = override.apiKey;
  } else {
    const row = await loadToolConfig(ctx);
    if (!row?.searchProvider || !row.searchKeyCipher || !row.searchKeyIv || !row.searchKeyEncKey) {
      throw new DirectError(
        "联网搜索还没配置：请用户去指挥台「联网搜索」填一次 Tavily 或 Brave 的 API Key（有免费额度），填好后 web_search 才能用。本次不要假装联网。",
      );
    }
    if (row.searchKeyEncKey === HOST_KEY_MARKER) {
      throw new DirectError(
        "已保存的搜索 Key 凭据已失效，请用户去指挥台「联网搜索」重新填一次。本次不要假装联网。",
      );
    }
    provider = row.searchProvider;
    try {
      apiKey = await decryptSecret(
        row.searchKeyCipher,
        row.searchKeyIv,
        row.searchKeyEncKey,
      );
    } catch {
      throw new DirectError(
        "已保存的搜索 Key 解不开，请用户去指挥台「联网搜索」重新填一次。本次不要假装联网。",
      );
    }
  }
  const count = Math.min(8, Math.max(1, Math.round(maxResults) || 5));
  const result =
    provider === "tavily"
      ? await apiHttpCall(ctx, {
          url: "https://api.tavily.com/search",
          method: "POST",
          apiKey,
          body: {
            query,
            max_results: count,
            search_depth: "basic",
            include_answer: true,
          },
          timeoutMs: 30_000,
          allowedHost: "api.tavily.com",
        })
      : await apiHttpCall(ctx, {
          url: `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`,
          method: "GET",
          apiKey: null,
          headers: { "x-subscription-token": apiKey },
          timeoutMs: 30_000,
          allowedHost: "api.search.brave.com",
        });
  if (result.status < 200 || result.status >= 300) {
    throw new DirectError(
      `联网搜索失败：${apiErrorDetail(result.status, result.bodyText, apiKey)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.bodyText);
  } catch {
    throw new DirectError("联网搜索返回了看不懂的内容");
  }
  const text =
    provider === "tavily"
      ? formatTavilyResults(parsed)
      : formatBraveResults(parsed);
  if (!override) {
    await ctx
      .db<typeof schema>()
      .update(schema.toolConfig)
      .set({ searchLastOkAt: new Date(), searchLastError: null, updatedAt: new Date() })
      .where(eq(schema.toolConfig.id, 1))
      .catch(() => undefined);
  }
  return text || `搜索「${query}」没有返回结果，换个关键词再试。`;
}

async function executeAgentTool(
  ctx: Ctx,
  sessionId: number,
  call: ToolCallRequest,
): Promise<{ text: string; ok: boolean }> {
  const strArg = (key: string): string =>
    typeof call.args[key] === "string" ? (call.args[key] as string).trim() : "";
  const numArg = (key: string, fallback: number): number =>
    typeof call.args[key] === "number" && Number.isFinite(call.args[key])
      ? (call.args[key] as number)
      : fallback;
  try {
    switch (call.name) {
      case "web_search": {
        const query = strArg("query");
        if (!query) return { text: "web_search 需要 query 关键词。", ok: false };
        const text = await runWebSearch(ctx, query, numArg("max_results", 5));
        return { text: `搜索「${query}」结果：\n\n${text}`.slice(0, 9000), ok: true };
      }
      case "fetch_url": {
        const rawUrl = strArg("url");
        let url: URL;
        try {
          url = new URL(rawUrl);
        } catch {
          return { text: `fetch_url 地址不合法：${rawUrl.slice(0, 200)}`, ok: false };
        }
        if (url.protocol !== "https:") {
          return { text: "fetch_url 只读 https 网页，这个地址不是 https。", ok: false };
        }
        const result = await apiHttpCall(ctx, {
          url: url.toString(),
          method: "GET",
          apiKey: null,
          timeoutMs: 30_000,
          allowedHost: url.hostname,
          allowCrossHostRedirect: true,
        });
        if (result.status < 200 || result.status >= 300) {
          return {
            text: `读网页失败：${url.hostname} 返回 ${result.status}。换个链接或用搜索摘要继续。`,
            ok: false,
          };
        }
        const isHtml =
          result.contentType.includes("text/html") ||
          /^\s*<!doctype html|^\s*<html/i.test(result.bodyText);
        const text = isHtml
          ? htmlToText(result.bodyText)
          : result.contentType.startsWith("text/") ||
              result.contentType.includes("json")
            ? result.bodyText.trim()
            : "";
        if (!text) {
          return {
            text: `这个链接返回的是 ${result.contentType || "未知类型"}，读不出正文文本。`,
            ok: false,
          };
        }
        const clipped = text.slice(0, 9000);
        return {
          text: `网页 ${url.toString()} 正文${text.length > clipped.length ? `（已截断，全文约 ${text.length} 字）` : ""}：\n\n${clipped}`,
          ok: true,
        };
      }
      case "current_time": {
        const timezone = strArg("timezone") || "Asia/Shanghai";
        try {
          const formatted = new Intl.DateTimeFormat("zh-CN", {
            timeZone: timezone,
            dateStyle: "full",
            timeStyle: "medium",
          }).format(new Date());
          return { text: `当前时间（${timezone}）：${formatted}`, ok: true };
        } catch {
          return {
            text: `时区 ${timezone} 不认识，请用 IANA 时区名如 Asia/Shanghai。`,
            ok: false,
          };
        }
      }
      case "search_session_history": {
        const query = strArg("query");
        if (!query) {
          return { text: "search_session_history 需要 query 关键词。", ok: false };
        }
        const limit = Math.min(8, Math.max(1, Math.round(numArg("limit", 5))));
        const pattern = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
        const rows = await ctx
          .db<typeof schema>()
          .select()
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.sessionId, sessionId),
              isNull(schema.messages.supersededAt),
              ne(schema.messages.senderType, "system"),
              sql`${schema.messages.content} LIKE ${pattern} ESCAPE '\\'`,
            ),
          )
          .orderBy(desc(schema.messages.id))
          .limit(limit);
        if (rows.length === 0) {
          return {
            text: `本会话旧消息里没找到含「${query}」的内容，换个关键词或基于摘要回答。`,
            ok: true,
          };
        }
        const lines = rows
          .slice()
          .reverse()
          .map((row) => {
            const at = row.content.toLowerCase().indexOf(query.toLowerCase());
            const start = Math.max(0, at - 200);
            const excerpt = row.content.slice(start, start + 800);
            return `#${row.id} ${row.senderName}：${start > 0 ? "…" : ""}${excerpt}${start + 800 < row.content.length ? "…" : ""}`;
          });
        return {
          text: `本会话历史中含「${query}」的消息（需要某条完整原文时在回复末尾写 [[回读:#id]]，下一轮自动补入）：\n\n${lines.join("\n\n")}`.slice(0, 9000),
          ok: true,
        };
      }
      case "calculator": {
        const expression = strArg("expression");
        if (!expression) {
          return { text: "calculator 需要 expression 表达式。", ok: false };
        }
        try {
          const value = evaluateExpression(expression.slice(0, 500));
          return {
            text: `${expression} = ${formatNumber(value)}`,
            ok: true,
          };
        } catch (error) {
          return {
            text: `算不出来：${error instanceof Error ? error.message : "表达式有误"}。请检查表达式后重试。`,
            ok: false,
          };
        }
      }
      case "unit_convert": {
        const value = numArg("value", NaN);
        const from = strArg("from");
        const to = strArg("to");
        if (!Number.isFinite(value) || !from || !to) {
          return {
            text: "unit_convert 需要 value、from、to，如 value=1, from=km, to=mi。",
            ok: false,
          };
        }
        try {
          const converted = convertUnit(value, from, to);
          return {
            text: `${formatNumber(value)} ${converted.fromLabel} = ${formatNumber(converted.result)} ${converted.toLabel}`,
            ok: true,
          };
        } catch (error) {
          return {
            text: error instanceof Error ? error.message : "换算失败",
            ok: false,
          };
        }
      }
      case "date_calc": {
        try {
          const text = dateCalc({
            operation: strArg("operation"),
            date: strArg("date"),
            otherDate: strArg("other_date") || undefined,
            amount:
              typeof call.args.amount === "number" ? call.args.amount : undefined,
            unit: strArg("unit") || undefined,
          });
          return { text, ok: true };
        } catch (error) {
          return {
            text: error instanceof Error ? error.message : "日期计算失败",
            ok: false,
          };
        }
      }
      case "weather": {
        const city = strArg("city");
        if (!city) return { text: "weather 需要 city 城市名。", ok: false };
        const days = Math.min(7, Math.max(1, Math.round(numArg("days", 3))));
        // Open-Meteo 免费公开接口（无需 Key）：先地理编码定位
        // 城市，再拉当前天气与预报；域名白名单钉死。
        const geo = await apiHttpCall(ctx, {
          url: `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`,
          method: "GET",
          apiKey: null,
          timeoutMs: 20_000,
          allowedHost: "geocoding-api.open-meteo.com",
        });
        if (geo.status < 200 || geo.status >= 300) {
          return {
            text: `天气接口暂时不可用（地理编码返回 ${geo.status}），请用 web_search 查 ${city} 天气，或如实说明查不到。`,
            ok: false,
          };
        }
        let place: Record<string, unknown> | undefined;
        try {
          const parsed = JSON.parse(geo.bodyText) as {
            results?: Record<string, unknown>[];
          };
          place = parsed.results?.[0];
        } catch {
          place = undefined;
        }
        if (
          !place ||
          typeof place.latitude !== "number" ||
          typeof place.longitude !== "number"
        ) {
          return {
            text: `没找到城市「${city}」，请换个写法（如带省份/英文名）再试，或用 web_search 查。`,
            ok: false,
          };
        }
        const timezone =
          typeof place.timezone === "string" && place.timezone
            ? place.timezone
            : "Asia/Shanghai";
        const forecast = await apiHttpCall(ctx, {
          url:
            `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
            `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m` +
            `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
            `&timezone=${encodeURIComponent(timezone)}&forecast_days=${days}`,
          method: "GET",
          apiKey: null,
          timeoutMs: 20_000,
          allowedHost: "api.open-meteo.com",
        });
        if (forecast.status < 200 || forecast.status >= 300) {
          return {
            text: `天气接口暂时不可用（预报返回 ${forecast.status}），请用 web_search 查，或如实说明查不到。`,
            ok: false,
          };
        }
        let forecastJson: unknown;
        try {
          forecastJson = JSON.parse(forecast.bodyText);
        } catch {
          return { text: "天气接口返回了看不懂的内容，请用 web_search 查。", ok: false };
        }
        const adminLine = [place.admin1, place.country]
          .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
          .join(" · ");
        return {
          text: formatWeather({
            placeName: typeof place.name === "string" ? place.name : city,
            adminLine,
            forecast: forecastJson,
          }),
          ok: true,
        };
      }
      case "exchange_rate": {
        const from = normalizeCurrency(strArg("from"));
        const to = normalizeCurrency(strArg("to"));
        const amount = numArg("amount", 1);
        if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) {
          return {
            text: "exchange_rate 需要 from/to 货币代码或中文名，如 USD→CNY、美元→人民币。",
            ok: false,
          };
        }
        if (from === to) {
          return { text: `${from} 换 ${to} 是同一种货币，汇率 1。`, ok: true };
        }
        // Frankfurter（欧洲央行参考汇率，免费无 Key）。
        const result = await apiHttpCall(ctx, {
          url: `https://api.frankfurter.dev/v1/latest?base=${from}&symbols=${to}`,
          method: "GET",
          apiKey: null,
          timeoutMs: 20_000,
          allowedHost: "api.frankfurter.dev",
        });
        if (result.status < 200 || result.status >= 300) {
          return {
            text: `汇率接口暂时不可用（返回 ${result.status}），请用 web_search 查 ${from}→${to} 汇率，或如实说明查不到，不要凭记忆报。`,
            ok: false,
          };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(result.bodyText);
        } catch {
          return { text: "汇率接口返回了看不懂的内容，请用 web_search 查。", ok: false };
        }
        return {
          text: formatExchangeRate({ from, to, amount, payload }),
          ok: true,
        };
      }
      case "translate": {
        const text = strArg("text").slice(0, 500);
        const from = (strArg("from") || "auto").slice(0, 12);
        const to = strArg("to").slice(0, 12);
        if (!text || !to) {
          return {
            text: "translate 需要 text 与 to（目标语言代码，如 en、zh-CN）。",
            ok: false,
          };
        }
        // MyMemory 免费接口（匿名额度有限）：额度用完时
        // formatTranslate 如实标注不可用，模型自己翻译。
        const result = await apiHttpCall(ctx, {
          url: `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(`${from}|${to}`)}`,
          method: "GET",
          apiKey: null,
          timeoutMs: 20_000,
          allowedHost: "api.mymemory.translated.net",
        });
        if (result.status < 200 || result.status >= 300) {
          return {
            text: `翻译接口暂时不可用（返回 ${result.status}）。请你自己完成翻译，并在回复里说明这是模型翻译。`,
            ok: false,
          };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(result.bodyText);
        } catch {
          return {
            text: "翻译接口返回了看不懂的内容。请你自己完成翻译，并说明这是模型翻译。",
            ok: false,
          };
        }
        return formatTranslate({ text, from, to, payload });
      }
      default:
        return {
          text: `工具 ${call.name} 不存在。可用工具：${toolDefinitions()
            .map(
              (definition) =>
                (definition.function as { name?: string })?.name ?? "",
            )
            .filter(Boolean)
            .join("、")}。`,
          ok: false,
        };
    }
  } catch (error) {
    return {
      text:
        error instanceof DirectError
          ? error.message
          : `工具 ${toolLabel(call.name)} 执行失败，请换个方式继续或如实说明。`,
      ok: false,
    };
  }
}

// 直连流式：优先在 action worker 里直接 fetch SSE，逐增量回调落库
// （前端 1 秒轮询渲染正文与可折叠思考）；worker fetch 被 SSRF 守卫
// 拒绝或通道不支持流式时，回退特权宿主整段调用，诚实标注阶段。
// Key 只发往座位保存的接口域名（URL 由保存的 endpoint 构建）。
async function directChatCall(
  ctx: Ctx,
  member: MemberRow,
  apiKey: string,
  assembly: z.infer<typeof assembledContextSchema>,
  onDelta?: (partial: {
    content: string;
    reasoning: string;
    stage: string;
  }) => Promise<void>,
  options?: {
    toolsEnabled?: boolean;
    sessionId?: number;
    userContent?: string;
    shouldStop?: () => Promise<boolean>;
    onToolTrace?: (trace: ToolStep[], stage: string) => Promise<void>;
  },
): Promise<ChatResult> {
  // system 头：灵魂文本（成员自有，稳定）+ 组装的 systemContext
  // 首段身份文档（固定前缀）+ 本次派发行。没写灵魂时只给一
  // 句角色行，身份与圆桌规矩以身份文档为准，不再叠写死文案；
  // 旧快照没有身份文档时保留完整兜底，模型不丢圆桌意识。
  const system =
    member.soulText.trim() ||
    (assembly.identityDocMode === "full"
      ? `你是${vendorName(member)}${member.role ? `，${member.role}` : ""}。`
      : `你是${vendorName(member)}${member.role ? `，${member.role}` : ""}，是「CY与AI伙伴们」圆桌空间的一员，由 Wang 指挥，和其他成员在同一个会话里开会：你的发言所有成员都能看到并会直接接着用，不要说「发给另一个模型看」。结论先行简洁，交付物（提示词/代码/文案）单独成块干净可取用，引用他人观点点名。上下文里的对话原文是大家共享的同一份材料，直接回答用户当前问题。`);
  // 图片本体以多模态内容块随请求发送（最近的优先，最多 4 张）；
  // 已知不支持视觉的座位不发图，组装文本里已诚实标注看不到。
  // 取图失败/超上限没送达的图片，在文本开头如实说明，不让模型
  // 以为自己看过。
  const vision = visionSupportOf(member);
  const imageAttachments = assembly.attachments.filter(
    (attachment) => attachment.kind === "image",
  );
  const imageParts: { type: string; image_url: { url: string } }[] = [];
  if (vision !== "no") {
    let imageBytes = 0;
    for (const attachment of [...imageAttachments].reverse()) {
      if (imageParts.length >= 4) break;
      const image = await fetchAttachmentImage(ctx, attachment);
      if (image) {
        // 总字节预算：base64 合计超 10MB 的图不送达并如实标注，
        // 不让请求体撑爆特权通道上限整轮失败。
        if (imageBytes + image.dataBase64.length > 10 * 1024 * 1024) {
          continue;
        }
        imageBytes += image.dataBase64.length;
        imageParts.unshift({
          type: "image_url",
          image_url: {
            url: `data:${image.mimeType};base64,${image.dataBase64}`,
          },
        });
      }
    }
  }
  const undeliveredImages =
    vision === "no" ? 0 : imageAttachments.length - imageParts.length;
  const deliveryNote =
    undeliveredImages > 0
      ? `【图片送达说明】本次上下文里有 ${imageAttachments.length} 张图片附件，其中 ${imageParts.length} 张已随请求以图片内容块发送，另 ${undeliveredImages} 张没能送达（取图失败或超过单次上限）；没送达的图你看不到，请不要假装看过，评价时只依据已收到的图片。\n\n`
      : "";
  // 原生多轮：system = 灵魂 + 全局背景/置顶/摘要/回读/索引，
  // 历史按 role 发（自己之前的回复是 assistant，用户与别的成员
  // 发言是带署名的 user），当前问题独立最后一条 user（图片多模
  // 态块附在这条）。旧快照没有原生材料时回退整段 assembledText；
  // 接口拒绝原生格式时降级梯子也会回退整段，不丢图不丢上下文。
  const nativeAvailable = assembly.currentText.length > 0;
  const nativeMessages = (withImages: boolean) => {
    const systemText = assembly.systemContext
      ? `${system}\n\n${assembly.systemContext}\n\n（说明：下面是圆桌共享对话历史，你自己之前的回复以 assistant 角色出现，用户与其他成员的发言以带署名的 user 角色出现；最后一条 user 是用户当前问题原文。）`
      : `${system}\n\n（说明：下面是圆桌共享对话历史，你自己之前的回复以 assistant 角色出现，用户与其他成员的发言以带署名的 user 角色出现；最后一条 user 是用户当前问题原文。）`;
    const history: { role: string; content: string }[] = [];
    for (const entry of assembly.contextMessages) {
      const isOwn =
        entry.senderType === "member" && entry.memberId === member.id;
      const role = isOwn ? "assistant" : "user";
      const content = isOwn
        ? entry.content
        : entry.text || `${entry.senderName}：${entry.content}`;
      const last = history[history.length - 1];
      if (last && last.role === role) {
        last.content = `${last.content}\n\n${content}`;
      } else {
        history.push({ role, content });
      }
    }
    if (history[0]?.role === "assistant") {
      history.unshift({ role: "user", content: "（以下是圆桌共享的对话历史）" });
    }
    const currentText = deliveryNote + assembly.currentText;
    return [
      { role: "system", content: systemText },
      ...history,
      {
        role: "user",
        content:
          withImages && imageParts.length > 0
            ? [{ type: "text", text: currentText }, ...imageParts]
            : currentText,
      },
    ];
  };
  const buildPayload = (
    withReasoning: boolean,
    withImages: boolean,
    stream: boolean,
    textOverride?: string,
    native = true,
  ) => ({
    model: member.modelName,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(withReasoning ? reasoningParams(member) : {}),
    messages:
      native && nativeAvailable && textOverride === undefined
        ? nativeMessages(withImages)
        : [
            { role: "system", content: system },
            {
              role: "user",
              content:
                withImages && imageParts.length > 0
                  ? [
                      {
                        type: "text",
                        text: textOverride ?? deliveryNote + assembly.assembledText,
                      },
                      ...imageParts,
                    ]
                  : (textOverride ?? deliveryNote + assembly.assembledText),
            },
          ],
  });
  const imagesRejectedText =
    imageParts.length > 0
      ? `【图片送达说明】图片内容块被接口拒绝，${imageParts.length} 张图片本体没有送达，你看不到这些图；请明确说明看不到，不要假装看过，也不要根据文件名猜测画面。\n\n${assembly.assembledText}`
      : undefined;
  const url = chatCompletionsUrl(member);
  const endpointHost = (() => {
    try {
      return new URL(normalizeEndpoint(member.endpointUrl)).hostname;
    } catch {
      return null;
    }
  })();
  if (!endpointHost || new URL(url).hostname !== endpointHost) {
    throw new DirectError("接口地址与保存 Key 时的域名不一致，已拒绝发送");
  }


  // 智能体循环（联网/工具开启时）：请求带 tools 定义，模型自己
  // 决定调什么工具，空间后端执行只读工具并把结果回喂，循环至
  // 模型给出最终答复，上限 6 步防烧钱；每步轨迹实时落库等待行
  // 显示、完成后定稿到回复。工具轮次用整段调用（流式 tool_calls
  // 增量各家形状不一，整段最稳），推理仍默认 high。通道拒绝
  // tools 参数时降级「先搜后答」并标注，不假装模型自主调用。
  if (options?.toolsEnabled && options.sessionId) {
    const sessionId = options.sessionId;
    const configured = await searchConfigured(ctx);
    const initialMessages = (
      nativeAvailable
        ? nativeMessages(true)
        : buildPayload(true, true, false, undefined, false).messages
    ) as Record<string, unknown>[];
    const firstMessage = initialMessages[0];
    if (firstMessage && typeof firstMessage.content === "string") {
      firstMessage.content = `${firstMessage.content}\n\n${toolSystemNote(configured)}`;
    }
    let withReasoning = true;
    let imagesStripped = false;
    const callModel = async (
      messages: Record<string, unknown>[],
      withTools: boolean,
    ): Promise<ModelTurn> => {
      const attempt = async (): Promise<ModelTurn> => {
        const payload: Record<string, unknown> = {
          model: member.modelName,
          stream: false,
          ...(withReasoning ? reasoningParams(member) : {}),
          ...(withTools
            ? { tools: toolDefinitions(), tool_choice: "auto" }
            : {}),
          messages,
        };
        let bodyText: string;
        let contentType = "application/json";
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(payload),
            redirect: "error",
            signal: AbortSignal.timeout(240_000),
          });
          bodyText = (await response.text()).slice(0, 4_000_000);
          contentType = response.headers.get("content-type") ?? contentType;
          if (!response.ok) {
            const error = new DirectError(
              apiErrorDetail(response.status, bodyText, apiKey),
            );
            (error as { status?: number }).status = response.status;
            throw error;
          }
        } catch (error) {
          if (error instanceof DirectError) throw error;
          if (!isProvablyPreSendFetchFailure(error)) {
            throw new DirectError(
              "直连请求结果未知（可能已送达服务端并计费），为避免重复扣费没有自动重试；请确认后再点直连重试或改走总管中转",
            );
          }
          // Worker fetch 被 SSRF/网络拒绝（请求未发出）：回退特权宿主整段调用。
          const result = await apiHttpCall(ctx, {
            url,
            method: "POST",
            apiKey,
            body: payload,
            timeoutMs: 240_000,
            allowedHost: endpointHost,
          });
          if (result.status < 200 || result.status >= 300) {
            const httpError = new DirectError(
              apiErrorDetail(result.status, result.bodyText, apiKey),
            );
            (httpError as { status?: number }).status = result.status;
            throw httpError;
          }
          bodyText = result.bodyText;
          contentType = result.contentType;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          // 个别通道整段也回 SSE：按流式解析正文（无 tool_calls）。
          const sse = parseChatResponse(bodyText, contentType, apiKey);
          return { ...sse, toolCalls: [] };
        }
        const choices = (parsed as { choices?: unknown[] })?.choices;
        const first = Array.isArray(choices) ? choices[0] : undefined;
        const message = (first as { message?: Record<string, unknown> })
          ?.message;
        const parts = deltaParts(parsed);
        return {
          content: parts.content.trim(),
          reasoning: parts.reasoning.trim(),
          usage: parts.usage,
          toolCalls: parseToolCalls(message),
        };
      };
      try {
        return await attempt();
      } catch (error) {
        const status = (error as { status?: number })?.status;
        const message = error instanceof Error ? error.message : "";
        if (status !== 400 && status !== 422) throw error;
        // 通道明确拒绝 tools/function 参数：标记降级，先搜后答。
        if (
          withTools &&
          /tool|function[_ ]?call/i.test(message) &&
          /not support|unsupported|unknown|invalid|unrecognized|not allowed|不支持/i.test(
            message,
          )
        ) {
          throw new ToolsUnsupportedError(message);
        }
        // 先去可选推理参数保工具重试；仍拒且还没调过工具时去图
        // 重试（图片没送达在轨迹/正文如实标注由模型说明）。
        if (withReasoning) {
          withReasoning = false;
          return await callModel(messages, withTools);
        }
        if (
          !imagesStripped &&
          imageParts.length > 0 &&
          !messages.some((entry) => entry.role === "tool")
        ) {
          imagesStripped = true;
          for (const entry of messages) {
            if (Array.isArray(entry.content)) {
              const textPart = (entry.content as Record<string, unknown>[]).find(
                (part) => part.type === "text",
              );
              entry.content = `${typeof textPart?.text === "string" ? textPart.text : ""}\n\n【图片送达说明】图片内容块被接口拒绝，图片本体没有送达，你看不到这些图，请明确说明不要假装看过。`;
            }
          }
          return await callModel(messages, withTools);
        }
        if (withTools) throw new ToolsUnsupportedError(message);
        throw error;
      }
    };
    if (onDelta) {
      await onDelta({
        content: "",
        reasoning: "",
        stage: "工具已开启，模型判断是否需要查资料",
      }).catch(() => undefined);
    }
    const loop = await runAgentLoop({
      messages: initialMessages,
      callModel,
      executeTool: (call) => executeAgentTool(ctx, sessionId, call),
      degradeSearchText: async () => {
        const query = (options.userContent ?? "").trim().slice(0, 200);
        if (!query) return "";
        return await runWebSearch(ctx, query, 5).catch(() => "");
      },
      onStep: async (trace, stage) => {
        if (options.onToolTrace) {
          await options.onToolTrace(trace, stage).catch(() => undefined);
        }
        if (onDelta) {
          await onDelta({ content: "", reasoning: "", stage }).catch(
            () => undefined,
          );
        }
      },
      shouldStop: options.shouldStop,
    });
    if (!loop.content.trim()) {
      throw new DirectError(
        "模型调用工具后没有返回正文，可能是思考占满了输出或通道异常",
      );
    }
    return {
      content: loop.degradedNote
        ? `（${loop.degradedNote}）\n\n${loop.content.trim()}`
        : loop.content.trim(),
      reasoning: loop.reasoning,
      usage: loop.usage,
      toolTrace: loop.trace,
      degradedNote: loop.degradedNote,
    };
  }

  let streamedContent = false;
  const streamOnce = async (
    payload: Record<string, unknown>,
  ): Promise<ChatResult> => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        accept: "text/event-stream",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(240_000),
    });
    if (!response.ok) {
      const text = (await response.text().catch(() => "")).slice(0, 4000);
      const error = new DirectError(apiErrorDetail(response.status, text, apiKey));
      (error as { status?: number }).status = response.status;
      throw error;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body || !contentType.includes("text/event-stream")) {
      const text = await response.text();
      return parseChatResponse(text, contentType, apiKey);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let reasoning = "";
    let usage: UsageInfo | null = null;
    let lastFlush = 0;
    const flush = async (stage: string, force = false) => {
      if (content) streamedContent = true;
      if (!onDelta) return;
      const now = Date.now();
      if (!force && now - lastFlush < 600) return;
      lastFlush = now;
      await onDelta({ content, reasoning, stage }).catch(() => undefined);
    };
    await flush("已连接，等待模型思考", true);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const parts = deltaParts(JSON.parse(data));
          content += parts.content;
          reasoning += parts.reasoning;
          if (parts.usage) usage = parts.usage;
        } catch {
          // Keep-alive lines are not content.
        }
      }
      await flush(content ? "正在生成" : "思考中");
    }
    await flush("正在生成", true);
    return { content: content.trim(), reasoning: reasoning.trim(), usage };
  };

  const isContextLengthError = (text: string): boolean =>
    /context[_ ]?length|maximum context|too many tokens|token limit|input.*too long|上下文.*(超|过长)|超过.*上下文/i.test(
      text,
    );
  const trimmedAssemblyText = (): string => {
    const recent = assembly.contextMessages.slice(-12);
    return [
      assembly.systemContext,
      "「上下文超窗降级：更早原文已省略，只保留最近对话与当前问题；关键信息缺失时请明确说明，不要编造」",
      recent.map((entry) => entry.text || `${entry.senderName}：${entry.content}`).join("\n\n"),
      `「用户当前问题（原文，未改写）」\n${deliveryNote}${assembly.currentText}`,
    ]
      .filter(Boolean)
      .join("\n\n");
  };
  try {
    let result: ChatResult;
    try {
      result = await streamOnce(buildPayload(true, true, true));
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status !== 400 && status !== 422) throw error;
      // 降级梯子：先去掉可选推理参数、保留图片重试；仍被拒才
      // 去掉图片，并把「图片没送达」写进文本让模型如实说明。
      try {
        result = await streamOnce(buildPayload(false, true, true));
      } catch (retryError) {
        const retryStatus = (retryError as { status?: number })?.status;
        if (retryStatus !== 400 && retryStatus !== 422) throw retryError;
        try {
          // 原生多轮格式被拒：回退整段 assembledText，图片保留。
          result = await streamOnce(
            buildPayload(false, true, true, undefined, false),
          );
        } catch (legacyError) {
          const legacyStatus = (legacyError as { status?: number })?.status;
          if (legacyStatus !== 400 && legacyStatus !== 422) throw legacyError;
          const legacyMessage =
            legacyError instanceof Error ? legacyError.message : "";
          result = await streamOnce(
            isContextLengthError(legacyMessage)
              ? buildPayload(false, true, true, trimmedAssemblyText(), false)
              : buildPayload(false, false, true, imagesRejectedText, false),
          );
        }
      }
    }
    if (!result.content) {
      throw new DirectError("模型没有返回正文，可能是思考占满了输出或通道异常");
    }
    return result;
  } catch (error) {
    if (error instanceof DirectError) throw error;
    if (streamedContent) {
      // 已收到部分正文后断流：不自动整段重调，避免重复计费；
      // 部分内容已在等待行展示，失败原因如实落库可改走中转。
      throw new DirectError(
        "流式输出中途中断，已收到的部分内容见上方；为避免重复计费没有自动重试，可改走总管中转再发一次",
      );
    }
    if (!isProvablyPreSendFetchFailure(error)) {
      throw new DirectError(
        "直连请求结果未知（可能已送达服务端并计费），为避免重复扣费没有自动重试；请确认后再点直连重试或改走总管中转",
      );
    }
    // Worker fetch refused pre-send (SSRF guard / DNS / connect
    // refused): fall back to the privileged host whole-response call.
    if (onDelta) {
      await onDelta({
        content: "",
        reasoning: "",
        stage: "流式通道不可用，改整段等待",
      }).catch(() => undefined);
    }
    let result = await apiHttpCall(ctx, {
      url,
      method: "POST",
      apiKey,
      body: buildPayload(true, true, isGeminiSeat(member)),
      timeoutMs: 240_000,
      allowedHost: endpointHost,
    });
    if (result.status === 400 || result.status === 422) {
      result = await apiHttpCall(ctx, {
        url,
        method: "POST",
        apiKey,
        body: buildPayload(false, true, isGeminiSeat(member)),
        timeoutMs: 240_000,
        allowedHost: endpointHost,
      });
    }
    if (result.status === 400 || result.status === 422) {
      result = await apiHttpCall(ctx, {
        url,
        method: "POST",
        apiKey,
        body: buildPayload(
          false,
          true,
          isGeminiSeat(member),
          undefined,
          false,
        ),
        timeoutMs: 240_000,
        allowedHost: endpointHost,
      });
    }
    if (result.status === 400 || result.status === 422) {
      result = await apiHttpCall(ctx, {
        url,
        method: "POST",
        apiKey,
        body: isContextLengthError(result.bodyText)
          ? buildPayload(
              false,
              true,
              isGeminiSeat(member),
              trimmedAssemblyText(),
              false,
            )
          : buildPayload(
              false,
              false,
              isGeminiSeat(member),
              imagesRejectedText,
              false,
            ),
        timeoutMs: 240_000,
        allowedHost: endpointHost,
      });
    }
    if (result.status < 200 || result.status >= 300) {
      throw new DirectError(apiErrorDetail(result.status, result.bodyText, apiKey));
    }
    const parsed = parseChatResponse(result.bodyText, result.contentType, apiKey);
    if (!parsed.content) {
      throw new DirectError("模型没有返回正文，可能是思考占满了输出或通道异常");
    }
    return parsed;
  }
}

async function planImageCall(
  ctx: Ctx,
  userMessage: MessageRow,
): Promise<ImagePromptPlan> {
  const history =
    userMessage.sessionId !== null
      ? (await loadSessionHistory(ctx, userMessage.sessionId)).filter(
          (row) => row.id < userMessage.id,
        )
      : [];
  return extractImagePromptPlan(
    history,
    userMessage.content,
    userMessage.quoteExcerpt ?? "",
    userMessage.quoteMessageId ?? null,
    quotesOfRow(userMessage),
  );
}

// 64 位 FNV-1a + 长度：付费幂等键与组装哈希用，碰撞概率远低于
// 32 位 djb2；只做防重/对账指纹，不做安全用途。
function strongHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `${hash.toString(36)}-${text.length.toString(36)}`;
}

type GeneratedImage = {
  content: string;
  images: ReplyImage[];
  usage: UsageInfo | null;
  plan: ImagePromptPlan;
};

// 付费生图唯一入口（幂等账本）：claim_key = 成员+模型+锚点消息
// +prompt 哈希+意图键。界面每次点击「重新生成」带新意图键 =
// 用户明确再生成一次；不带意图键的 agent/post_submit/派发重试
// 用确定性键，同一重生重复执行只许一次真实付费调用，重复时
// 复用已存结果图。沙箱验证必须走 dryRun，禁止真实付费调用
// （2026-12-19 沙箱验证+生产各生成一次、后台多次 $0.09）。
async function paidImageCall(
  ctx: Ctx,
  args: {
    member: MemberRow;
    apiKey: string;
    userMessage: MessageRow;
    attachments: AttachmentInfo[];
    anchorMessageId: number;
    intent: string;
  },
): Promise<GeneratedImage & { reused: boolean }> {
  const db = ctx.db<typeof schema>();
  const plan = await planImageCall(ctx, args.userMessage);
  const promptHash = strongHash(plan.prompt);
  const claimKey = `img:${strongHash(
    [args.member.id, args.member.modelName, args.anchorMessageId, promptHash, args.intent].join("|"),
  )}`;
  const now = new Date();
  const [claimed] = await db
    .insert(schema.imageGenerationClaims)
    .values({
      claimKey,
      anchorMessageId: args.anchorMessageId,
      memberId: args.member.id,
      modelName: args.member.modelName,
      promptHash,
      promptChars: plan.prompt.length,
      intent: args.intent,
      status: "claimed",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning({ claimKey: schema.imageGenerationClaims.claimKey });
  if (!claimed) {
    const [existing] = await db
      .select()
      .from(schema.imageGenerationClaims)
      .where(eq(schema.imageGenerationClaims.claimKey, claimKey))
      .limit(1);
    if (
      existing?.status === "claimed" &&
      Date.now() - existing.updatedAt.getTime() > 15 * 60_000
    ) {
      // 执行进程中途消失（后台被回收等）：claim 悬空超过 15 分钟
      // 按结果未知收尾，挡同键自动重调但不再永久锁死。
      // CAS：只接管仍是 claimed 且仍过期的行。原 worker 若刚在
      // 这两步之间写了 succeeded，不能被覆盖成 failed 破坏幂等。
      await db
        .update(schema.imageGenerationClaims)
        .set({
          status: "failed",
          error: "生成执行中断，结果未知，服务端可能已生成并计费",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.imageGenerationClaims.claimKey, claimKey),
            eq(schema.imageGenerationClaims.status, "claimed"),
            lt(
              schema.imageGenerationClaims.updatedAt,
              new Date(Date.now() - 15 * 60_000),
            ),
          ),
        )
        .catch((error: unknown) => {
          console.error("[roundtable] 过期生图 claim 收尾失败", error);
        });
      throw new DirectError(
        "同一次生图上次执行中断、结果未知，服务端可能已生成并计费；为防重复计费没有自动重调，请确认后台账单后手动点「重新生成」",
      );
    }
    // succeeded，或 failed 但结果图已落 blob（付费生成后账本
    // 更新恰好失败留下的）：都直接复用已付费的结果图，绝不
    // 让它成孤儿 blob、更不重复付费重调。
    if (
      (existing?.status === "succeeded" || existing?.status === "failed") &&
      existing.resultBlobKey
    ) {
      let meta: { usage?: UsageInfo | null; sizeBytes?: number; storedAt?: string } = {};
      try {
        meta = JSON.parse(existing.resultUsage || "{}") as typeof meta;
      } catch {
        meta = {};
      }
      const image = await fetchAttachmentImage(ctx, {
        id: 0,
        filename: existing.resultFilename || "image.png",
        mimeType: existing.resultMimeType || "image/png",
        sizeBytes: meta.sizeBytes ?? 0,
        kind: "image",
        blobKey: existing.resultBlobKey,
        url: "",
        textContent: "",
        origin: "generated",
        hasExtractedText: false,
        createdAt: meta.storedAt ?? "",
        posterUrl: "",
      });
      if (image) {
        return {
          content: existing.resultContent,
          images: [
            {
              dataBase64: image.dataBase64,
              filename: existing.resultFilename || "image.png",
              mimeType: image.mimeType,
            },
          ],
          usage: meta.usage ?? null,
          plan,
          reused: true,
        };
      }
      throw new DirectError(
        "这张图已经生成过（幂等账本已记录成功），但结果图没能读回；为防重复计费没有再次调用生图 API，请手动点「重新生成」再生成一张",
      );
    }
    if (existing?.status === "failed") {
      throw new DirectError(
        `同一次生图上次结果未知（${existing.error || "接口未明确返回"}），服务端可能已生成并计费；为防重复计费没有自动重调，请确认后台账单后手动点「重新生成」`,
      );
    }
    throw new DirectError(
      "同一次生图正在生成或结果待确认，为防重复计费没有再次调用生图 API；稍后刷新查看，仍没有图再手动点「重新生成」",
    );
  }
  // 已付费结果的落账信息：blob 写好后若账本更新失败，catch
  // 里据此重试落账/保留 blob 键，不留孤儿。
  let storedResult: {
    generated: GeneratedImage;
    resultBlobKey: string | null;
    first: GeneratedImage["images"][number] | undefined;
    sizeBytes: number;
  } | null = null;
  const persistSucceeded = async () => {
    if (!storedResult) return;
    const { generated, resultBlobKey, first, sizeBytes } = storedResult;
    await db
      .update(schema.imageGenerationClaims)
      .set({
        status: "succeeded",
        resultBlobKey,
        resultFilename: first?.filename ?? "",
        resultMimeType: first?.mimeType ?? "",
        resultContent: generated.content,
        resultUsage: JSON.stringify({
          usage: generated.usage,
          sizeBytes,
          storedAt: new Date().toISOString(),
        }),
        error: "",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.imageGenerationClaims.claimKey, claimKey),
          eq(schema.imageGenerationClaims.status, "claimed"),
        ),
      );
  };
  try {
    const generated = await directImageCall(
      ctx,
      args.member,
      args.apiKey,
      args.userMessage,
      args.attachments,
      plan,
    );
    const first = generated.images[0];
    let resultBlobKey: string | null = null;
    let sizeBytes = 0;
    if (first) {
      const binary = atob(first.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      sizeBytes = bytes.length;
      resultBlobKey = `image-claims/${claimKey.replace(/[^a-z0-9-]/gi, "_")}-${Date.now()}.${first.mimeType === "image/jpeg" ? "jpg" : "png"}`;
      await ctx.blobs.put(resultBlobKey, bytes, {
        contentType: first.mimeType,
      });
    }
    storedResult = { generated, resultBlobKey, first, sizeBytes };
    // 账本落账重试 3 次：图已付费生成、blob 已存，偶发 DB
    // 抖动不该把成功打成 failed 留孤儿 blob。
    let persistError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await persistSucceeded();
        persistError = null;
        break;
      } catch (error) {
        persistError = error;
      }
    }
    if (persistError) throw persistError;
    return { ...generated, reused: false };
  } catch (error) {
    // 图已生成且 blob 已存、只是落账失败：再试落账，成了就
    // 正常返回结果（不让已付费的图丢在孤儿 blob 里）。
    if (storedResult?.resultBlobKey) {
      try {
        await persistSucceeded();
        return { ...storedResult.generated, reused: false };
      } catch (persistError) {
        console.error(
          "[roundtable] 生图结果落账重试仍失败，保留 blob 键待复用",
          persistError,
        );
        // 落账仍失败：把 blob 键写进 failed 行，下次同键调用
        // 走上面的复用路径把图读回，不重复付费。
        await db
          .update(schema.imageGenerationClaims)
          .set({
            status: "failed",
            resultBlobKey: storedResult.resultBlobKey,
            resultFilename: storedResult.first?.filename ?? "",
            resultMimeType: storedResult.first?.mimeType ?? "",
            resultContent: storedResult.generated.content,
            resultUsage: JSON.stringify({
              usage: storedResult.generated.usage,
              sizeBytes: storedResult.sizeBytes,
              storedAt: new Date().toISOString(),
            }),
            error: "图片已生成并保存，但账本落账失败；同键重试会直接复用这张图",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.imageGenerationClaims.claimKey, claimKey),
              eq(schema.imageGenerationClaims.status, "claimed"),
            ),
          )
          .catch((updateError: unknown) => {
            console.error(
              "[roundtable] 生图 failed 行保留 blob 键失败",
              updateError,
            );
          });
        throw new DirectError(
          "图片已经生成并保存，但账本记录没写上；再点一次「重新生成」会直接复用这张已付费的图，不会重复计费",
        );
      }
    }
    const message = error instanceof Error ? error.message : "未知错误";
    // 明确未计费才释放 claim 允许同键重试：429 限流、4xx 拒绝
    // （参数/安全拒绝没出图）、请求根本没发出去的网络守卫拦截。
    // 5xx/超时/无图返回结果未知，可能已计费，保留 claim 挡重调。
    const statusMatch = message.match(/接口返回 (\d{3})/);
    const status = statusMatch ? Number(statusMatch[1]) : null;
    const releasable =
      status === 429 ||
      (status !== null && status >= 400 && status < 500 && status !== 408) ||
      isPreSendNetworkRefusal(message);
    if (releasable) {
      await db
        .delete(schema.imageGenerationClaims)
        .where(
          and(
            eq(schema.imageGenerationClaims.claimKey, claimKey),
            eq(schema.imageGenerationClaims.status, "claimed"),
          ),
        )
        .catch((error: unknown) => {
          console.error("[roundtable] 释放生图 claim 失败", error);
        });
    } else {
      await db
        .update(schema.imageGenerationClaims)
        .set({ status: "failed", error: message, updatedAt: new Date() })
        .where(
          and(
            eq(schema.imageGenerationClaims.claimKey, claimKey),
            eq(schema.imageGenerationClaims.status, "claimed"),
          ),
        )
        .catch((error: unknown) => {
          console.error("[roundtable] 生图 claim 标记失败出错", error);
        });
    }
    throw error;
  }
}

// 生图 API 调用：先走 worker fetch（与文本流式同通道，不受
// daemon 单次请求 30 秒墙钟预算限制——2026-12-19 生产重生
// msg296 接口耗时 29.37 秒、叠加组装开销撞预算，付了费图却
// 没换上）；worker fetch 被 SSRF/DNS 守卫在发送前拒绝（请求
// 没发出去、没计费）才回退特权宿主通道；超时/断连等结果未知
// 的失败绝不回退重发，防二次计费。域名钉住保存 Key 时的域名。
async function imageApiHttpCall(
  ctx: Ctx,
  args: {
    url: string;
    apiKey: string;
    body: unknown;
    allowedHost: string | null;
  },
): Promise<{ status: number; contentType: string; bodyText: string }> {
  const url = new URL(args.url);
  if (
    url.protocol !== "https:" ||
    !args.allowedHost ||
    url.hostname.toLowerCase() !== args.allowedHost.toLowerCase()
  ) {
    throw new DirectError("接口地址与保存 Key 时的域名不一致，已拒绝发送");
  }
  try {
    const response = await fetch(args.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${args.apiKey}`,
      },
      body: JSON.stringify(args.body),
      redirect: "error",
      signal: AbortSignal.timeout(280_000),
    });
    const bodyText = (await response.text()).slice(0, 16_000_000);
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      bodyText,
    };
  } catch (error) {
    if (!isProvablyPreSendFetchFailure(error)) {
      throw new DirectError(
        "生图请求结果未知（可能已送达服务端并计费），为避免重复扣费没有自动重试；请确认后台账单后再手动点「重新生成」",
      );
    }
    const result = await apiHttpCall(ctx, {
      url: args.url,
      method: "POST",
      apiKey: args.apiKey,
      body: args.body,
      timeoutMs: 280_000,
      allowedHost: args.allowedHost,
    });
    return {
      status: result.status,
      contentType: result.contentType,
      bodyText: result.bodyText,
    };
  }
}

async function directImageCall(
  ctx: Ctx,
  member: MemberRow,
  apiKey: string,
  userMessage: MessageRow,
  attachments: AttachmentInfo[],
  precomputedPlan?: ImagePromptPlan,
): Promise<GeneratedImage> {
  // 提炼层：引用式指令从最近成员消息提取干净提示词，绝不把
  // 会话原文/组装上下文整包当 prompt（见 extractImagePromptPlan）。
  const plan = precomputedPlan ?? (await planImageCall(ctx, userMessage));
  const prompt = plan.prompt;
  const planNote = `（${plan.sourceLabel}；画幅 ${plan.aspectLabel}；本次生成 1 张${plan.requestedCount > 1 ? `，提示词/指令提到 ${plan.requestedCount} 张、未全部生成` : ""}。实际发给生图 API 的 prompt 见发送预览）`;
  const referenceImages = attachments.filter(
    (attachment) => attachment.kind === "image",
  );

  if (member.providerType === "gemini-image") {
    const base = normalizeEndpoint(member.endpointUrl);
    const nativeBase = base.endsWith("/v1beta")
      ? base
      : `${base.replace(/\/v1$/, "")}/v1beta`;
    const parts: Record<string, unknown>[] = [{ text: prompt }];
    let referencesSent = 0;
    for (const attachment of referenceImages.slice(0, 4)) {
      const image = await fetchAttachmentImage(ctx, attachment);
      if (image) {
        referencesSent += 1;
        parts.push({
          inlineData: { mimeType: image.mimeType, data: image.dataBase64 },
        });
      }
    }
    let result = await imageApiHttpCall(ctx, {
      url: `${nativeBase}/models/${encodeURIComponent(member.modelName)}:generateContent`,
      apiKey,
      body: {
        contents: [{ parts }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          ...(plan.geminiAspectRatio
            ? { imageConfig: { aspectRatio: plan.geminiAspectRatio } }
            : {}),
        },
      },
      allowedHost: endpointHostOf(member),
    });
    if (result.status === 400 || result.status === 422) {
      // 渠道不认 imageConfig 时去掉画幅参数重试（prompt 文本里
      // 已写明画幅），不因为参数形态整单失败。
      result = await imageApiHttpCall(ctx, {
        url: `${nativeBase}/models/${encodeURIComponent(member.modelName)}:generateContent`,
        apiKey,
        body: {
          contents: [{ parts }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
        },
        allowedHost: endpointHostOf(member),
      });
    }
    if (result.status < 200 || result.status >= 300) {
      throw new DirectError(
        apiErrorDetail(result.status, result.bodyText, apiKey),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.bodyText);
    } catch {
      throw new DirectError("生图接口返回了看不懂的内容");
    }
    const candidates = (parsed as { candidates?: unknown[] })?.candidates;
    const first = Array.isArray(candidates) ? candidates[0] : undefined;
    const responseParts =
      (first as { content?: { parts?: unknown[] } })?.content?.parts ?? [];
    let text = "";
    const images: ReplyImage[] = [];
    for (const part of responseParts) {
      if (!part || typeof part !== "object") continue;
      const record = part as Record<string, unknown>;
      if (typeof record.text === "string") text += record.text;
      const inline = record.inlineData as
        | { data?: unknown; mimeType?: unknown }
        | undefined;
      if (inline && typeof inline.data === "string" && inline.data) {
        const mimeType =
          typeof inline.mimeType === "string" && inline.mimeType
            ? inline.mimeType
            : "image/png";
        images.push({
          dataBase64: inline.data,
          filename: `${vendorName(member)}.${mimeType === "image/jpeg" ? "jpg" : "png"}`,
          mimeType,
        });
      }
    }
    if (images.length === 0) {
      throw new DirectError(
        `生图接口没有返回图片${text.trim() ? `：${text.trim().slice(0, 200)}` : ""}`,
      );
    }
    const notes: string[] = [];
    if (referenceImages.length > 0 && referencesSent === 0) {
      notes.push("（参考图没能随直连请求发过去，这张是按文字描述生成的）");
    }
    return {
      content: [text.trim(), planNote, ...notes].filter(Boolean).join("\n"),
      images,
      usage: usageOf(
        (parsed as { usageMetadata?: unknown })?.usageMetadata,
      ),
      plan,
    };
  }

  // OpenAI 生图 (and any OpenAI-compatible images seat).
  const base = normalizeEndpoint(member.endpointUrl);
  let result = await imageApiHttpCall(ctx, {
    url: base.endsWith("/images/generations")
      ? base
      : `${base}/images/generations`,
    apiKey,
    body: {
      model: member.modelName,
      prompt,
      n: 1,
      size: plan.openAiSize,
      quality: "low",
    },
    allowedHost: endpointHostOf(member),
  });
  if (
    (result.status === 400 || result.status === 422) &&
    plan.openAiSize !== "1024x1024"
  ) {
    result = await imageApiHttpCall(ctx, {
      url: base.endsWith("/images/generations")
        ? base
        : `${base}/images/generations`,
      apiKey,
      body: {
        model: member.modelName,
        prompt,
        n: 1,
        size: "1024x1024",
        quality: "low",
      },
      allowedHost: endpointHostOf(member),
    });
  }
  if (result.status < 200 || result.status >= 300) {
    throw new DirectError(apiErrorDetail(result.status, result.bodyText, apiKey));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.bodyText);
  } catch {
    throw new DirectError("生图接口返回了看不懂的内容");
  }
  const data = (parsed as { data?: unknown[] })?.data;
  const item = (Array.isArray(data) ? data[0] : undefined) as
    | { b64_json?: unknown; url?: unknown; revised_prompt?: unknown }
    | undefined;
  const images: ReplyImage[] = [];
  if (item && typeof item.b64_json === "string" && item.b64_json) {
    images.push({
      dataBase64: item.b64_json,
      filename: `${vendorName(member)}.png`,
      mimeType: "image/png",
    });
  } else if (item && typeof item.url === "string" && item.url) {
    const fetched = await apiHttpCall(ctx, {
      url: item.url,
      method: "GET",
      apiKey: null,
      timeoutMs: 60_000,
    });
    if (fetched.bodyBase64) {
      const mimeType = fetched.contentType.startsWith("image/")
        ? fetched.contentType.split(";")[0] ?? "image/png"
        : "image/png";
      images.push({
        dataBase64: fetched.bodyBase64,
        filename: `${vendorName(member)}.${mimeType === "image/jpeg" ? "jpg" : "png"}`,
        mimeType,
      });
    }
  }
  if (images.length === 0) {
    throw new DirectError("生图接口没有返回图片");
  }
  const notes: string[] = [];
  if (referenceImages.length > 0) {
    notes.push("（直连生图接口不支持参考图，这张是按文字描述生成的）");
  }
  return {
    content: [planNote, ...notes].join("\n"),
    images,
    usage: usageOf((parsed as { usage?: unknown })?.usage),
    plan,
  };
}

// After a direct failure, decide the user message's queue status: it
// only becomes "failed" when nobody is still in flight — every
// outstanding seat is a failed direct call the user can re-route.
async function settleAfterDirectFailure(
  ctx: Ctx,
  userMessageId: number,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const [message] = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, userMessageId))
    .limit(1);
  if (!message || !message.hostStatus || message.hostStatus === "replied") {
    return;
  }
  const members = await loadMembers(ctx);
  const replies = await db
    .select({ memberId: schema.messages.memberId })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.replyToId, userMessageId),
        eq(schema.messages.senderType, "member"),
        isNull(schema.messages.supersededAt),
      ),
    );
  const repliedIds = new Set(
    replies
      .map((reply) => reply.memberId)
      .filter((id): id is number => id !== null),
  );
  const outstanding: MemberRow[] = [];
  for (const id of parseTargetIds(message.targetMemberIds)) {
    const resolved = resolveMember(members, id);
    if (
      resolved &&
      isReachableSeat(resolved) &&
      !repliedIds.has(resolved.id) &&
      !outstanding.some((member) => member.id === resolved.id)
    ) {
      outstanding.push(resolved);
    }
  }
  if (outstanding.length === 0) {
    await db
      .update(schema.messages)
      .set({ hostStatus: "replied" })
      .where(eq(schema.messages.id, userMessageId));
    return;
  }
  const dispatches = await db
    .select()
    .from(schema.directDispatches)
    .where(eq(schema.directDispatches.userMessageId, userMessageId));
  const hubDispatches = await db
    .select()
    .from(schema.hubDispatches)
    .where(eq(schema.hubDispatches.userMessageId, userMessageId));
  const latestOf = <T extends { id: number; memberId: number }>(
    rows: T[],
    memberId: number,
  ): T | undefined =>
    rows
      .filter((row) => row.memberId === memberId)
      .sort((a, b) => b.id - a.id)[0];
  const stillInFlight = outstanding.some((member) => {
    // 直连与 Hub 两条路线都查：改道/重试后旧路线行还在，
    // 任一最新行在途就不能结算。
    const dispatch = latestOf(dispatches, member.id);
    const hubDispatch = latestOf(hubDispatches, member.id);
    if (!dispatch && !hubDispatch) return true; // Manager-relay seat.
    return (
      dispatch?.status === "pending" ||
      dispatch?.status === "processing" ||
      hubDispatch?.status === "pending" ||
      hubDispatch?.status === "processing"
    );
  });
  await db
    .update(schema.messages)
    .set({ hostStatus: stillInFlight ? "processing" : "failed" })
    .where(eq(schema.messages.id, userMessageId));
}

// 自动改走总管中转：直连在真正调用 API 之前就被拦下时（凭据解不开、
// SSRF/DNS 误杀、连接被拒等请求根本没发出去的情况），不让用户看到
// 一条失败就没下文——派发转 relayed 回到总管队列、发系统提示、通知
// 总管并行补调。健康失败计数不记（没真正调用过 API），最近错误如实
// 留痕。API 已返回的失败（401/余额/限流/模型无正文等）不走这里，
// 仍如实失败等用户决定，避免自动重调重复计费。
async function autoRelayDirectDispatch(
  ctx: Ctx,
  dispatch: DirectDispatchRow,
  member: MemberRow,
  seat: MemberRow,
  userMessage: MessageRow,
  dispatchError: string,
  memberError: string,
  systemContent: string,
): Promise<"relayed"> {
  const db = ctx.db<typeof schema>();
  // 条件转移：只有仍是本次 attempt 的 processing 执行能转中转；
  // 已被用户停止或被新 attempt 接管时不重复通知总管。
  const [claimed] = await db
    .update(schema.directDispatches)
    .set({
      status: "relayed",
      error: dispatchError,
      stage: "已改走总管中转",
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.directDispatches.id, dispatch.id),
        eq(schema.directDispatches.status, "processing"),
        eq(schema.directDispatches.attempts, dispatch.attempts),
      ),
    )
    .returning({ id: schema.directDispatches.id });
  if (!claimed) return "skipped" as never;
  await db
    .update(schema.members)
    .set({
      apiDirectLastError: memberError,
      apiDirectLastFailAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(schema.members.id, member.id));
  await db
    .update(schema.messages)
    .set({ hostStatus: "pending" })
    .where(eq(schema.messages.id, userMessage.id));
  await db.insert(schema.messages).values({
    sessionId: dispatch.sessionId,
    senderType: "system",
    memberId: member.id,
    senderName: "系统",
    content: systemContent,
    targetMemberIds: "[]",
    hostStatus: null,
    replyToId: userMessage.id,
  });
  const [sessionRow] = await db
    .select({ id: schema.sessions.id, title: schema.sessions.title })
    .from(schema.sessions)
    .where(eq(schema.sessions.id, dispatch.sessionId))
    .limit(1);
  await notifyManager(
    ctx,
    userMessage.id,
    sessionRow ?? null,
    [seat],
    `roundtable-dispatch-${userMessage.id}-autorelay-${member.id}-${dispatch.id}`,
  );
  ctx.invalidateQueries();
  return "relayed";
}

// 请求还没发出去就被拦下的直连失败：SSRF/DNS 守卫拒绝、域名解析
// 不到、连接被拒/解析失败。这类失败 API 没收到请求、没计费，自动
// 改走总管中转补调是安全的；超时、断流、接口返回错误不在此列。
// worker fetch 失败是否可证明请求没发到服务端（SSRF 守卫拦截、
// DNS/连接被拒）：只有这类才回退整段调用；超时/断连等歧义失败
// 服务端可能已生成并计费，标 unknown 提示用户确认，不自动重发。
function isProvablyPreSendFetchFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return false;
  }
  return /ssrf|private|内网|blocked|not allowed|forbidden|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|解析不到|已拒绝/i.test(
    error.message,
  );
}

function isPreSendNetworkRefusal(message: string): boolean {
  return /解析到内网地址|防 SSRF|解析不到地址|已拒绝发送|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(
    message,
  );
}

async function executeDirectDispatch(
  ctx: Ctx,
  dispatch: DirectDispatchRow,
): Promise<"done" | "failed" | "skipped" | "relayed"> {
  const db = ctx.db<typeof schema>();
  const members = await loadMembers(ctx);
  const member = resolveMember(members, dispatch.memberId);
  const [userMessage] = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, dispatch.userMessageId))
    .limit(1);
  if (!member || !userMessage) {
    await db
      .update(schema.directDispatches)
      .set({ status: "failed", error: "成员或消息已不存在", leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(eq(schema.directDispatches.id, dispatch.id), eq(schema.directDispatches.status, "processing"), eq(schema.directDispatches.attempts, dispatch.attempts)));
    return "skipped";
  }
  // Already answered (e.g. manager relay beat a stale re-claim): done.
  const replies = await db
    .select({ memberId: schema.messages.memberId })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.replyToId, dispatch.userMessageId),
        eq(schema.messages.senderType, "member"),
        isNull(schema.messages.supersededAt),
        eq(schema.messages.memberId, member.id),
      ),
    );
  if (replies.length > 0) {
    await db
      .update(schema.directDispatches)
      .set({ status: "done", error: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(eq(schema.directDispatches.id, dispatch.id), eq(schema.directDispatches.status, "processing"), eq(schema.directDispatches.attempts, dispatch.attempts)));
    return "skipped";
  }
  const seat = withModelSnapshot(
    member,
    dispatch.modelName || selectedModelOf(member),
  );
  // 停止生成 / attempt 令牌：用户取消或新 attempt 接管后，
  // 即使 API 已经返回也不再写回回复、不覆盖新状态。
  const attempt = dispatch.attempts;
  const ownerWhere = and(
    eq(schema.directDispatches.id, dispatch.id),
    eq(schema.directDispatches.status, "processing"),
    eq(schema.directDispatches.attempts, attempt),
  );
  const wasCancelled = async (): Promise<boolean> => {
    const [row] = await db
      .select({
        status: schema.directDispatches.status,
        attempts: schema.directDispatches.attempts,
      })
      .from(schema.directDispatches)
      .where(eq(schema.directDispatches.id, dispatch.id))
      .limit(1);
    return row?.status !== "processing" || row?.attempts !== attempt;
  };
  // 心跳续租：长工具调用/慢流式期间租约不断续，回收逻辑只认
  // 租约过期，不会把合法长执行误判中断再派一个重复扣费。
  const heartbeatTimer = setInterval(() => {
    void (async () => {
      const rows = await db
        .update(schema.directDispatches)
        .set({
          leaseExpiresAt: new Date(Date.now() + 90_000),
          updatedAt: new Date(),
        })
        .where(ownerWhere)
        .returning({ id: schema.directDispatches.id })
        .catch(() => []);
      // 执行已结束/被取消/被接管：停心跳，不留定时器。
      if (rows.length === 0) clearInterval(heartbeatTimer);
    })();
  }, 30_000);
  try {
    if (!isApiDirectReady(member)) {
      throw new DirectError(
        apiKeySaved(member)
          ? "接口地址已变更，已保存的 Key 不会发往新地址，请在指挥台重新填写"
          : "还没有填写 API Key",
      );
    }
    const startedMs = Date.now();
    let apiKey: string;
    try {
      apiKey = await decryptSecretSmart(
        ctx,
        member.apiKeyCipher ?? "",
        member.apiKeyIv ?? "",
        member.apiKeyEncKey ?? "",
      );
    } catch (error) {
      if (!(error instanceof SecretDecryptError)) throw error;
      // 凭据解不开（宿主密钥不可用，或旧竞态孤儿密文）不是这个座位
      // API 的问题：自动改走总管中转，不报错等用户点重试。
      return await autoRelayDirectDispatch(
        ctx,
        dispatch,
        member,
        seat,
        userMessage,
        "直连凭据解不开，已自动改走总管中转",
        error.message,
        `${vendorName(member)} 直连凭据解不开，已自动改走总管中转调用；想恢复直连请在指挥台重新填一次 Key（保存会解密回读验证）。回复回来后会显示在这里。`,
      );
    }
    // legacy 密文保持 legacy，永不迁移到宿主密钥（跨调用不持久）。
    await db
      .update(schema.directDispatches)
      .set({
        stage: isImageSeat(member) ? "直连生成图片中" : "已连接，等待模型思考",
        partialContent: "",
        reasoningContent: "",
        toolTrace: "",
        leaseExpiresAt: new Date(Date.now() + 90_000),
        updatedAt: new Date(),
      })
      .where(ownerWhere);
    const attachments =
      (await loadAttachmentsByMessage(ctx, [userMessage.id], true)).get(
        userMessage.id,
      ) ?? [];
    if (isImageSeat(member)) {
      const generated = await paidImageCall(ctx, {
        member: seat,
        apiKey,
        userMessage,
        attachments,
        anchorMessageId: userMessage.id,
        intent: `dispatch:${dispatch.id}`,
      });
      if (await wasCancelled()) return "skipped";
      await postSeatReply(ctx, seat, {
        content: generated.content,
        replyToMessageId: userMessage.id,
        sessionId: dispatch.sessionId,
        images: generated.images,
        usage: generated.usage,
        durationMs: Date.now() - startedMs,
        route: "api-direct",
        sourceKey: `direct:${dispatch.id}:${attempt}`,
        executionId: dispatch.executionId ?? null,
        revision: dispatch.messageRevision ?? null,
        trustedDispatch: true,
      });
    } else {
      let assembly = parseContextSnapshot(userMessage.contextSnapshot).find(
        (entry) => entry.memberId === member.id,
      );
      if (!assembly) {
        const session = await loadSession(ctx, dispatch.sessionId);
        const history = (await loadSessionHistory(ctx, session.id)).filter(
          (row) => row.id !== userMessage.id,
        );
        assembly = assembleContext(session, history, {
          ledger: (await loadContextAssemblyMode(ctx)) === "ledger",
          scope: userMessage.contextScope,
          targetMemberId: member.id,
          targetMemberName: vendorName(member),
          currentContent: userMessage.content,
          currentSenderName: userMessage.senderName,
          currentAttachments: attachments,
          vision: visionSupportOf(member),
          globalContext: await loadGlobalContext(ctx),
          windowTokens: contextWindowOf(seat),
          calibrationFactor: member.usageCalibration,
          identity: identityInjection(seat, members, {
            modelName: seat.modelName,
            sessionTitle: session.title,
            direct: session.directMemberId === member.id,
          }),
          skill: resolveSkill(await loadSkills(ctx), {
            skillId: userMessage.skillId,
            skillAuto: userMessage.skillId !== null ? false : true,
            matchText: userMessage.content,
          }),
          currentQuotes: quotesOfRow(userMessage),
        });
      }
      const result = await directChatCall(
        ctx,
        seat,
        apiKey,
        assembly,
        async (partial) => {
          await db
            .update(schema.directDispatches)
            .set({
              partialContent: partial.content.slice(0, 20000),
              reasoningContent: partial.reasoning.slice(0, 20000),
              stage: partial.stage,
              leaseExpiresAt: new Date(Date.now() + 90_000),
              updatedAt: new Date(),
            })
            .where(ownerWhere);
          ctx.invalidateQueries();
        },
        {
          // 发送时快照：会话之后改开关不影响这一条的路线。
          toolsEnabled: userMessage.toolsEnabled,
          sessionId: dispatch.sessionId,
          userContent: userMessage.content,
          shouldStop: wasCancelled,
          onToolTrace: async (trace, stage) => {
            await db
              .update(schema.directDispatches)
              .set({
                toolTrace: JSON.stringify(trace.slice(0, 24)).slice(0, 20000),
                stage,
                leaseExpiresAt: new Date(Date.now() + 90_000),
                updatedAt: new Date(),
              })
              .where(ownerWhere);
            ctx.invalidateQueries();
          },
        },
      );
      if (await wasCancelled()) return "skipped";
      await postSeatReply(ctx, seat, {
        content: result.content,
        replyToMessageId: userMessage.id,
        sessionId: dispatch.sessionId,
        usage: result.usage,
        durationMs: Date.now() - startedMs,
        route: "api-direct",
        reasoningText: result.reasoning,
        toolTrace: result.toolTrace,
        skipCalibration: Boolean(result.toolTrace?.length),
        sourceKey: `direct:${dispatch.id}:${attempt}`,
        executionId: dispatch.executionId ?? null,
        revision: dispatch.messageRevision ?? null,
        trustedDispatch: true,
      });
    }
    const durationMs = Date.now() - startedMs;
    const [doneRow] = await db
      .update(schema.directDispatches)
      .set({
        status: "done",
        error: null,
        partialContent: "",
        reasoningContent: "",
        toolTrace: "",
        stage: "已完成",
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(ownerWhere)
      .returning({ id: schema.directDispatches.id });
    if (!doneRow) return "skipped";
    const successCount = member.apiDirectSuccessCount + 1;
    await db
      .update(schema.members)
      .set({
        apiDirectLastOkAt: new Date(),
        apiDirectLastError: null,
        apiDirectLastMs: durationMs,
        apiDirectAvgMs:
          member.apiDirectAvgMs === null
            ? durationMs
            : Math.round(
                (member.apiDirectAvgMs * member.apiDirectSuccessCount +
                  durationMs) /
                  successCount,
              ),
        apiDirectSuccessCount: successCount,
        updatedAt: new Date(),
      })
      .where(eq(schema.members.id, member.id));
    ctx.invalidateQueries();
    return "done";
  } catch (error) {
    if (await wasCancelled()) return "skipped";
    const message =
      error instanceof DirectError
        ? error.message
        : "直连调用出错，请稍后再试或改走总管中转";
    if (isPreSendNetworkRefusal(message)) {
      // SSRF/DNS/连接层误杀：请求根本没发到 API（没计费），自动改走
      // 总管中转补调并通知，不要让用户看到失败就没下文。与会话无关，
      // 原会话里照常能用，不需要换新会话。
      return await autoRelayDirectDispatch(
        ctx,
        dispatch,
        member,
        seat,
        userMessage,
        `直连被网络守卫拦截（${message}），已自动改走总管中转`,
        message,
        `${vendorName(member)} 直连被网络守卫拦截（${message}），已自动改走总管中转调用，不用换会话；回复回来后会显示在这里。`,
      );
    }
    const [failedRow] = await db
      .update(schema.directDispatches)
      .set({
        status: "failed",
        error: message,
        stage: "直连失败",
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(ownerWhere)
      .returning({ id: schema.directDispatches.id });
    if (!failedRow) return "skipped";
    await db
      .update(schema.members)
      .set({
        apiDirectLastError: message,
        apiDirectFailCount: member.apiDirectFailCount + 1,
        apiDirectLastFailAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.members.id, member.id));
    await db.insert(schema.messages).values({
      sessionId: dispatch.sessionId,
      senderType: "system",
      memberId: member.id,
      senderName: "系统",
      content: `${vendorName(member)} 直连调用失败：${message}。可以点这条消息下方的「改走总管中转重试」，或在指挥台检查它的 API Key 后点「直连重试」。`,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: userMessage.id,
    });
    await settleAfterDirectFailure(ctx, userMessage.id);
    ctx.invalidateQueries();
    return "failed";
  } finally {
    // 无论成功/失败/取消都停心跳，不留定时器在已结算的 ctx 上
    // 多发 DB 更新。
    clearInterval(heartbeatTimer);
  }
}

// Claim pending direct dispatches (plus stale processing ones whose
// page went away mid-call) and run them all in parallel.
async function runDirectDispatches(
  ctx: Ctx,
): Promise<{ executed: number; succeeded: number; failed: number }> {
  const db = ctx.db<typeof schema>();
  // 回收只认租约过期（执行中心跳续租）；无租约的旧行按
  // updatedAt 超 5 分钟无活动回收。合法长执行（联网工具多轮）
  // 不再被按 startedAt 误回收而重复调用付费 API。
  const now = new Date();
  const staleBefore = new Date(Date.now() - 5 * 60_000);
  const staleCondition = and(
    eq(schema.directDispatches.status, "processing"),
    or(
      lt(schema.directDispatches.leaseExpiresAt, now),
      and(
        isNull(schema.directDispatches.leaseExpiresAt),
        lt(schema.directDispatches.updatedAt, staleBefore),
      ),
    ),
  );
  const candidates = await db
    .select()
    .from(schema.directDispatches)
    .where(
      or(eq(schema.directDispatches.status, "pending"), staleCondition),
    )
    .orderBy(asc(schema.directDispatches.id))
    .limit(12);
  const claimed: DirectDispatchRow[] = [];
  for (const candidate of candidates) {
    // 租约过期重领设上限：worker 在付费调用后反复崩溃时不能
    // 无限重领重调（重复扣费）。已尝试 3 次仍卡 processing 的
    // 按失败收尾并留痕，用户可手动重试/改走中转。
    if (candidate.status === "processing" && candidate.attempts >= 3) {
      const [failedRow] = await db
        .update(schema.directDispatches)
        .set({
          status: "failed",
          error: "直连执行多次中断，已停止自动重试（防重复计费）",
          stage: "直连失败",
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.directDispatches.id, candidate.id),
            eq(schema.directDispatches.status, "processing"),
            eq(schema.directDispatches.attempts, candidate.attempts),
            staleCondition,
          ),
        )
        .returning({ id: schema.directDispatches.id });
      if (failedRow) {
        await db.insert(schema.messages).values({
          sessionId: candidate.sessionId,
          senderType: "system",
          memberId: candidate.memberId,
          senderName: "系统",
          content:
            "直连执行多次中断，已停止自动重试以防重复计费。可以点这条消息下方的「改走总管中转重试」，或确认接口状态后点「直连重试」。",
          targetMemberIds: "[]",
          hostStatus: null,
          replyToId: candidate.userMessageId,
        });
        await settleAfterDirectFailure(ctx, candidate.userMessageId).catch(
          (error: unknown) => {
            console.error("[roundtable] 直连重试上限结算失败", error);
          },
        );
        ctx.invalidateQueries();
      }
      continue;
    }
    const [row] = await db
      .update(schema.directDispatches)
      .set({
        status: "processing",
        startedAt: new Date(),
        attempts: candidate.attempts + 1,
        leaseExpiresAt: new Date(Date.now() + 90_000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.directDispatches.id, candidate.id),
          eq(schema.directDispatches.attempts, candidate.attempts),
          or(eq(schema.directDispatches.status, "pending"), staleCondition),
        ),
      )
      .returning();
    if (row) claimed.push(row);
  }
  if (claimed.length === 0) return { executed: 0, succeeded: 0, failed: 0 };
  const results = await Promise.all(
    claimed.map((dispatch) => executeDirectDispatch(ctx, dispatch)),
  );
  return {
    executed: claimed.length,
    succeeded: results.filter((result) => result === "done").length,
    failed: results.filter((result) => result === "failed").length,
  };
}

interface HubInteraction {
  id: number;
  agent_id: number;
  kind: string;
  title: string;
  description: string;
  status: string;
  decision_note: string | null;
  created_at: string;
}

interface HubTask {
  id: number;
  title: string;
  instruction: string;
  assignee_agent_id: number | null;
  status: string;
  result_summary: string | null;
  updated_at: string;
}

function hubTaskStatus(status: string): "todo" | "doing" | "done" {
  if (status === "done") return "done";
  if (status === "running" || status === "waiting_human") return "doing";
  return "todo";
}

// Hub 里新增的 Muse 账号自动入座：同步发现没对应座位的 agent
// 时，按现有最大执行号 +1 建「Muse 执行N号」座位（symbol 为
// 中文数字、provider muse 走毛绒头像、connection hub），之后
// @执行N号/@muse N号、接力、审批、1v1 全走现有通用链路。
// 账号标识优先 display_name（现有座位即账号名），含空格等不像
// 账号名时用 handle。account_name / hub_agent_id 唯一索引防并发
// 重复建座。
//
// 认领顺序（2026-12-19 admin 误建座位修复）：
// 1. Hub 管理员 agent（账号候选 = admin/管理员用户名）永不建座位
//    ——新账号登录完成前 Hub 先冒出一个 admin/auth_expired agent，
//    它不是一位 Muse 成员。
// 2. 已有座位按 hub_agent_id → 账号名匹配，匹配上回填 id，
//    display_name 改名时 account_name 跟着改（原地修正）。
// 3. 没匹配上的真实 agent 优先原地认领误建的 admin 座位
//    （执行三号 admin → liangzai0501），不新建重复号。
// 4. 若误建座位与改名后新建的重复座位同时存在（执行三号 admin
//    + 执行四号 liangzai0501），把重复座位并入误建座位：三号
//    拿到真实账号，四号隐藏停用并 mergedInto 三号。
// 5. 认领不掉的 admin 座位隐藏停用，不占成员栏。
const EXECUTOR_COLORS = ["#6d7f6a", "#5d7590", "#8a7a5c", "#7a6a8a", "#5c7a7d"];
async function ensureHubExecutorSeats(
  ctx: Ctx,
  agents: HubAgent[],
): Promise<MemberRow[]> {
  const db = ctx.db<typeof schema>();
  const config = await loadHubConfig(ctx);
  const adminUsername = config?.username || "admin";
  const realAgents = agents.filter(
    (agent) => !isHubAdminAgent(agent, adminUsername),
  );
  let members = await loadMembers(ctx);
  const matchedSeatIds = new Set<number>();
  const unmatchedAgents: HubAgent[] = [];

  for (const agent of realAgents) {
    const seat = matchSeatForAgent(members, agent);
    if (!seat) {
      unmatchedAgents.push(agent);
      continue;
    }
    matchedSeatIds.add(seat.id);
    const patch: Partial<MemberRow> = {};
    if (seat.hubAgentId !== agent.id) patch.hubAgentId = agent.id;
    const candidate = hubAgentAccountName(agent);
    const displayIsAccount = /^[\w.-]+$/.test(
      (agent.display_name ?? "").trim(),
    );
    if (
      displayIsAccount &&
      candidate &&
      seat.accountName !== candidate &&
      !members.some(
        (row) =>
          row.id !== seat.id &&
          row.accountName?.toLowerCase() === candidate.toLowerCase(),
      )
    ) {
      patch.accountName = candidate;
    }
    if (Object.keys(patch).length > 0) {
      patch.updatedAt = new Date();
      await db
        .update(schema.members)
        .set(patch)
        .where(eq(schema.members.id, seat.id));
      members = await loadMembers(ctx);
    }
  }

  const bogusAdminSeats = () =>
    members
      .filter(
        (row) =>
          isClaudeSeat(row) &&
          !row.isHost &&
          executorNumberOf(row) !== null &&
          !matchedSeatIds.has(row.id) &&
          ((row.accountName ?? "").toLowerCase() === "admin" ||
            (row.accountName ?? "").toLowerCase() ===
              adminUsername.trim().toLowerCase()),
      )
      .sort(
        (a, b) => (executorNumberOf(a) ?? 0) - (executorNumberOf(b) ?? 0),
      );

  // 未匹配的真实 agent 原地认领误建的 admin 座位。
  for (const agent of [...unmatchedAgents]) {
    const bogus = bogusAdminSeats()[0];
    const candidate = hubAgentAccountName(agent);
    if (!bogus || !candidate) break;
    await db
      .update(schema.members)
      .set({
        accountName: candidate,
        hubAgentId: agent.id,
        hidden: false,
        enabled: true,
        mergedIntoId: null,
        hubStatusText: hubAgentStatusLabel(agent.status),
        quotaText: null,
        syncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.members.id, bogus.id));
    matchedSeatIds.add(bogus.id);
    unmatchedAgents.splice(unmatchedAgents.indexOf(agent), 1);
    members = await loadMembers(ctx);
  }

  // 误建座位与改名后重复建的座位并存时并入误建座位（保低号）；
  // 并入条件保守：无未匹配 agent、且只有一个已匹配的自动建
  // 执行座位号大于误建座位。并不了的 admin 座位隐藏停用。
  for (const bogus of bogusAdminSeats()) {
    const bogusNumber = executorNumberOf(bogus) ?? 0;
    const duplicates = members.filter(
      (row) =>
        isClaudeSeat(row) &&
        !row.isHost &&
        !row.hidden &&
        row.isBuiltin &&
        matchedSeatIds.has(row.id) &&
        (executorNumberOf(row) ?? 0) > bogusNumber &&
        !CLAUDE_SEATS.some((seat) => seat.accountName === row.accountName),
    );
    const duplicate =
      unmatchedAgents.length === 0 && duplicates.length === 1
        ? duplicates[0]
        : undefined;
    if (duplicate) {
      const accountName = duplicate.accountName;
      const hubAgentId = duplicate.hubAgentId;
      await db
        .update(schema.members)
        .set({
          accountName: null,
          hubAgentId: null,
          hidden: true,
          enabled: false,
          mergedIntoId: bogus.id,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, duplicate.id));
      await db
        .update(schema.members)
        .set({
          accountName,
          hubAgentId,
          hidden: false,
          enabled: true,
          mergedIntoId: null,
          quotaText: duplicate.quotaText,
          hubStatusText: duplicate.hubStatusText,
          syncedAt: duplicate.syncedAt,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, bogus.id));
      await db
        .update(schema.sessions)
        .set({ directMemberId: bogus.id, updatedAt: new Date() })
        .where(eq(schema.sessions.directMemberId, duplicate.id));
      matchedSeatIds.delete(duplicate.id);
      matchedSeatIds.add(bogus.id);
    } else if (!bogus.hidden || bogus.enabled) {
      await db
        .update(schema.members)
        .set({ hidden: true, enabled: false, updatedAt: new Date() })
        .where(eq(schema.members.id, bogus.id));
    }
    members = await loadMembers(ctx);
  }

  for (const agent of unmatchedAgents) {
    const accountName = hubAgentAccountName(agent);
    if (!accountName) continue;
    const maxNumber = members.reduce(
      (max, row) => Math.max(max, executorNumberOf(row) ?? 0),
      0,
    );
    const number = maxNumber + 1;
    const numeral = EXECUTOR_NUMERALS[number - 1] ?? String(number);
    try {
      await db.insert(schema.members).values({
        name: `Muse 执行${numeral}号`,
        role: `执行${numeral}号`,
        kind: "ai",
        providerType: "muse",
        modelName: "",
        accountName,
        hubAgentId: agent.id,
        endpointUrl: null,
        connectionStatus: "hub",
        enabled: true,
        isBuiltin: true,
        isHost: false,
        color: EXECUTOR_COLORS[(number - 1) % EXECUTOR_COLORS.length] ?? "#6d7f6a",
        symbol: numeral.length === 1 ? numeral : numeral.slice(-1),
        sortOrder: number,
      });
    } catch (error) {
      if (!/unique|constraint/i.test(String(error))) throw error;
    }
    members = await loadMembers(ctx);
  }
  return members;
}

// Pull the console facts straight from Hub: agent online status and
// quota onto member cards, interaction cards into the approval center,
// and the Hub task board into the local board (mirrored by hub ids).
async function syncHubConsole(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  // 只写真有变化的行、只在有变化时通知前端刷新：以前每轮同步
  // 都摸一遍成员/审批/任务的 updatedAt 并 invalidate，会话页
  // 每半分钟就被无故重渲染一次，手机上看起来像在自动刷新。
  let consoleChanged = false;
  const agents = await listHubAgents(ctx);
  const members = await ensureHubExecutorSeats(ctx, agents);
  const config = await loadHubConfig(ctx);
  const adminUsername = config?.username || "admin";
  const agentToMember = new Map<number, MemberRow>();
  for (const agent of agents) {
    if (isHubAdminAgent(agent, adminUsername)) continue;
    const member = matchSeatForAgent(members, agent);
    if (member) agentToMember.set(agent.id, member);
  }

  // Quota: fleet snapshot; per-account failures keep the old text.
  type QuotaRow = {
    agent_id: number;
    ok: boolean;
    quota: {
      tier_name: string | null;
      percent_used: number | null;
      resets_at: number | null;
      status_subtitle: string | null;
      usage_row_value_label: string | null;
      topup_balance: number | null;
    } | null;
  };
  const quotas = await hubCall<QuotaRow[]>(
    ctx,
    "/api/agents/muse-quotas",
    {},
    "读取 Hub 额度",
  ).catch(() => [] as QuotaRow[]);
  const quotaByAgent = new Map(quotas.map((row) => [row.agent_id, row]));

  for (const agent of agents) {
    const member = agentToMember.get(agent.id);
    if (!member) continue;
    const row = quotaByAgent.get(agent.id);
    let quotaText = member.quotaText;
    if (row?.ok && row.quota) {
      const parts: string[] = [];
      if (row.quota.tier_name) parts.push(row.quota.tier_name);
      if (row.quota.percent_used !== null) {
        parts.push(`已用 ${Math.round(row.quota.percent_used)}%`);
      }
      if (row.quota.usage_row_value_label) {
        parts.push(row.quota.usage_row_value_label);
      }
      if (row.quota.topup_balance !== null) {
        parts.push(`充值余额 ${row.quota.topup_balance}`);
      }
      if (row.quota.resets_at) {
        const reset = new Date(row.quota.resets_at * 1000);
        parts.push(
          `${reset.getMonth() + 1}月${reset.getDate()}日重置`,
        );
      }
      if (parts.length > 0) quotaText = parts.join(" · ");
    }
    const hubStatusText = hubAgentStatusLabel(agent.status);
    // syncedAt 照常刷新（指挥台显示真实同步时间），但只有额度/
    // 在线文案真变了才算控制台变化、才通知前端刷新；客户端合并
    // 时也会忽略纯同步时间，会话页不会因此重渲染。
    if (member.quotaText !== quotaText || member.hubStatusText !== hubStatusText) {
      consoleChanged = true;
    }
    await db
      .update(schema.members)
      .set({
        quotaText,
        hubStatusText,
        syncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.members.id, member.id));
  }

  // Approvals: mirror Hub interaction cards.
  const interactionItems: HubInteraction[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const interactions = await hubCall<{ items: HubInteraction[] }>(
      ctx,
      `/api/interactions?page=${page}&page_size=50`,
      {},
      "读取 Hub 审批",
    );
    interactionItems.push(...(interactions.items ?? []));
    if ((interactions.items ?? []).length < 50) break;
  }
  for (const item of interactionItems) {
    const member = agentToMember.get(item.agent_id);
    const status =
      item.status === "approved"
        ? ("approved" as const)
        : item.status === "rejected" || item.status === "expired"
          ? ("rejected" as const)
          : ("pending" as const);
    const [existing] = await db
      .select()
      .from(schema.approvals)
      .where(eq(schema.approvals.hubInteractionId, item.id))
      .limit(1);
    if (existing) {
      // 本地已决定、Hub 还没同步到时，不把决定回退成 pending。
      const keepLocal =
        existing.status !== "pending" && status === "pending";
      const nextApproval = {
        title: item.title,
        detail: item.description,
        memberId: member?.id ?? existing.memberId,
        status: keepLocal ? existing.status : status,
        relayStatus: keepLocal
          ? existing.relayStatus
          : status === "pending"
            ? ("none" as const)
            : ("relayed" as const),
        decidedAt: keepLocal
          ? existing.decidedAt
          : status === "pending"
            ? null
            : (existing.decidedAt ?? new Date()),
        // 对账：Hub 已是本地同一决定时，待同步/结果未知的
        // 记录直接补成 synced，不用等用户点重试、更不用重发。
        decisionSyncStatus:
          existing.decisionId &&
          existing.status !== "pending" &&
          status === existing.status &&
          ["pending", "failed", "unknown"].includes(existing.decisionSyncStatus)
            ? ("synced" as const)
            : existing.decisionSyncStatus,
        decisionSyncError:
          existing.decisionId &&
          existing.status !== "pending" &&
          status === existing.status &&
          ["pending", "failed", "unknown"].includes(existing.decisionSyncStatus)
            ? null
            : existing.decisionSyncError,
      };
      const approvalChanged =
        existing.title !== nextApproval.title ||
        existing.detail !== nextApproval.detail ||
        existing.memberId !== nextApproval.memberId ||
        existing.status !== nextApproval.status ||
        existing.relayStatus !== nextApproval.relayStatus ||
        existing.decisionSyncStatus !== nextApproval.decisionSyncStatus ||
        (existing.decidedAt?.getTime() ?? null) !==
          (nextApproval.decidedAt?.getTime() ?? null);
      if (approvalChanged) {
        consoleChanged = true;
        await db
          .update(schema.approvals)
          .set({ ...nextApproval, updatedAt: new Date() })
          .where(eq(schema.approvals.id, existing.id));
      }
    } else {
      consoleChanged = true;
      await db.insert(schema.approvals).values({
        title: item.title,
        detail: item.description,
        memberId: member?.id ?? null,
        hubInteractionId: item.id,
        status,
        relayStatus: status === "pending" ? "none" : "relayed",
        decidedAt: status === "pending" ? null : new Date(),
      });
    }
  }

  // Tasks: mirror the Hub board.
  const taskItems: HubTask[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const tasks = await hubCall<{ items: HubTask[] }>(
      ctx,
      `/api/tasks?page=${page}&page_size=100`,
      {},
      "读取 Hub 任务",
    );
    taskItems.push(...(tasks.items ?? []));
    if ((tasks.items ?? []).length < 100) break;
  }
  for (const item of taskItems) {
    const assignee =
      item.assignee_agent_id !== null
        ? agentToMember.get(item.assignee_agent_id)
        : undefined;
    const [existing] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.hubTaskId, item.id))
      .limit(1);
    const values = {
      title: item.title,
      detail: item.instruction,
      assigneeMemberId: assignee?.id ?? existing?.assigneeMemberId ?? null,
      status: hubTaskStatus(item.status),
    };
    if (existing) {
      const taskChanged =
        existing.title !== values.title ||
        existing.detail !== values.detail ||
        existing.assigneeMemberId !== values.assigneeMemberId ||
        existing.status !== values.status;
      if (taskChanged) {
        consoleChanged = true;
        await db
          .update(schema.tasks)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.tasks.id, existing.id));
      }
    } else {
      consoleChanged = true;
      await db
        .insert(schema.tasks)
        .values({ ...values, updatedAt: new Date(), hubTaskId: item.id });
    }
  }
  await touchHubSync(ctx);
  if (consoleChanged) ctx.invalidateQueries();
}

// Re-dispatch a user message to its outstanding seats by their routes
// (Hub direct / API direct / manager relay). Shared by retry, edit-
// and-regenerate, and regenerate-one-reply: callers first supersede
// the old replies they replace, so outstanding recomputes honestly.
async function redispatchMessage(
  ctx: Ctx,
  args: {
    messageId: number;
    viaManager?: boolean;
    onlyMemberIds?: number[] | null;
    force?: boolean;
  },
): Promise<{ hostStatus: "pending" | "failed" | "replied" }> {
  const { messageId } = args;
  const viaManager = args.viaManager ?? false;
  const onlyMemberIds = args.onlyMemberIds ?? null;
  const force = args.force ?? false;

const db = ctx.db<typeof schema>();
await ensureSeed(ctx);
const [message] = await db
  .select()
  .from(schema.messages)
  .where(eq(schema.messages.id, messageId))
  .limit(1);
if (!message || message.senderType !== "user") {
  throw new Error("找不到这条用户消息");
}
if (!force && (!message.hostStatus || message.hostStatus === "replied")) {
  return { hostStatus: (message.hostStatus ?? "replied") as "replied" };
}
await db
  .update(schema.messages)
  .set({ hostStatus: "pending" })
  .where(eq(schema.messages.id, messageId));
const session =
  message.sessionId !== null
    ? ((
        await db
          .select()
          .from(schema.sessions)
          .where(eq(schema.sessions.id, message.sessionId))
          .limit(1)
      )[0] ?? null)
    : null;
const members = await loadMembers(ctx);
const targetIds = parseTargetIds(message.targetMemberIds);
const targetModels = parseTargetModels(message.targetModels);
const targetsById = new Map<number, MemberRow>();
for (const id of targetIds) {
  const resolved = resolveMember(members, id);
  if (resolved && resolved.enabled && isReachableSeat(resolved)) {
    targetsById.set(
      resolved.id,
      withModelSnapshot(resolved, targetModels[String(resolved.id)]),
    );
  }
}
const targets = [...targetsById.values()];
// Already-replied seats are not called again.
const replies = await db
  .select({ memberId: schema.messages.memberId })
  .from(schema.messages)
  .where(
    and(
      eq(schema.messages.replyToId, messageId),
      eq(schema.messages.senderType, "member"),
      isNull(schema.messages.supersededAt),
    ),
  );
const repliedIds = new Set(
  replies.map((r) => r.memberId).filter((id): id is number => id !== null),
);
const outstanding = targets.filter(
  (member) =>
    !repliedIds.has(member.id) &&
    (onlyMemberIds === null || onlyMemberIds.includes(member.id)),
);
// 没人欠回复（都已回复，或目标已不可达）：直接结算，不把
// hostStatus 先置 pending 再误落 failed 覆盖 replied。
if (outstanding.length === 0) {
  const settled = targets.length > 0 ? "replied" : "failed";
  await db
    .update(schema.messages)
    .set({ hostStatus: settled })
    .where(eq(schema.messages.id, messageId));
  return { hostStatus: settled };
}
const executions = await createExecutions(ctx, { message, members: outstanding, assemblies: parseContextSnapshot(message.contextSnapshot) });
const claudeOutstanding = outstanding.filter((member) => isClaudeSeat(member));
// API 直连座位：默认重置派发行等前端轮询认领并行直连；
// viaManager 时派发转 relayed，改由总管中转调用。
const directOutstanding = outstanding.filter(
  (member) => isExternalConnected(member) && isApiDirectReady(member),
);
const inFlightDirectIds = new Set<number>();
if (directOutstanding.length > 0 && session) {
  for (const member of directOutstanding) {
    const [existing] = await db
      .select()
      .from(schema.directDispatches)
      .where(
        and(
          eq(schema.directDispatches.userMessageId, messageId),
          eq(schema.directDispatches.memberId, member.id),
        ),
      )
      .orderBy(desc(schema.directDispatches.id))
      .limit(1);
    if (viaManager) {
      if (existing) {
        // 在途直连（租约未过期）不许改走中转：原执行还在调
        // API，改走会让总管再调一次重复扣费。只转已失败/待派/
        // 租约已过期的行；仍在途的座位从中转名单剔除（见下）。
        const leaseAlive =
          existing.status === "processing" &&
          existing.leaseExpiresAt !== null &&
          existing.leaseExpiresAt.getTime() > Date.now();
        if (!leaseAlive) {
          await db
            .update(schema.directDispatches)
            .set({
              status: "relayed",
              error: "已改走总管中转重试",
              leaseExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.directDispatches.id, existing.id),
                inArray(schema.directDispatches.status, [
                  "pending",
                  "failed",
                  "processing",
                  "cancelled",
                ]),
              ),
            );
        } else {
          inFlightDirectIds.add(member.id);
        }
      }
    } else if (!existing) {
      await db.insert(schema.directDispatches).values({
        userMessageId: messageId, sessionId: session.id, memberId: member.id,
        modelName: member.modelName, status: "pending",
        executionId: executions.get(member.id)?.id ?? null, messageRevision: message.revision ?? 1,
      });
    } else if (
      existing.status !== "processing" ||
      existing.leaseExpiresAt === null ||
      existing.leaseExpiresAt.getTime() <= Date.now()
    ) {
      await db
        .update(schema.directDispatches)
        .set({ status: "pending", error: null, leaseExpiresAt: null, executionId: executions.get(member.id)?.id ?? null, messageRevision: message.revision ?? 1, updatedAt: new Date() })
        .where(
          and(
            eq(schema.directDispatches.id, existing.id),
            eq(schema.directDispatches.attempts, existing.attempts),
          ),
        );
    } else {
      inFlightDirectIds.add(member.id);
    }
  }
  const relayedNow = directOutstanding.filter(
    (member) => !inFlightDirectIds.has(member.id),
  );
  for (const member of relayedNow) await updateExecutionRoute(ctx, messageId, member.id, viaManager ? "relay" : "api-direct", "processing");
  if (viaManager && relayedNow.length > 0) {
    await db.insert(schema.messages).values({
      sessionId: session.id,
      senderType: "system",
      memberId: null,
      senderName: "系统",
      content: `已改走总管中转：总管会并行调用 ${relayedNow.map((member) => vendorName(member)).join("、")} 的 API，回复回来后显示在这里。`,
      targetMemberIds: "[]",
      hostStatus: null,
      replyToId: messageId,
    });
  }
}
const config = await loadHubConfig(ctx);
let dispatched: MemberRow[] = [];
const hubFailedIds = new Set<number>();
if (claudeOutstanding.length > 0 && hubConfigured(config) && session) {
  try {
    await db
      .update(schema.hubDispatches)
      .set({ status: "failed", error: "已重新发送", updatedAt: new Date() })
      .where(
        and(
          eq(schema.hubDispatches.userMessageId, messageId),
          eq(schema.hubDispatches.status, "pending"),
          inArray(
            schema.hubDispatches.memberId,
            claudeOutstanding.map((member) => member.id),
          ),
        ),
      );
    const history = (await loadSessionHistory(ctx, session.id)).filter(
      (row) => row.id !== message.id,
    );
    const messageAttachments =
      (await loadAttachmentsByMessage(ctx, [message.id], true)).get(
        message.id,
      ) ?? [];
    const hubGlobalContext = await loadGlobalContext(ctx);
    const hubLevels = await hubDispatchLevels(
      ctx,
      claudeOutstanding.map((member) => member.id),
    );
    const { plans: hubPlans, levels: hubEffectiveLevels } =
      await hubDispatchPlans(
        ctx,
        session,
        claudeOutstanding.map((member) => member.id),
        {
          globalContext: hubGlobalContext,
          currentMessageId: messageId,
          levels: hubLevels,
        },
      );
    const hubIdentityForce = await identityDocForceIds(
      ctx,
      session.id,
      claudeOutstanding,
      members,
    );
    const hubAssemblies = claudeOutstanding.map((member) =>
      assembleHubContext(session, history, {
        level: hubEffectiveLevels.get(member.id) ?? 0,
        hubPlan: hubPlans.get(member.id),
        identityDocForce: hubIdentityForce.has(member.id),
        globalContext: hubGlobalContext,
        roster: members,
        targetMember: member,
        currentContent: message.content,
        currentSenderName: message.senderName,
        currentAttachments: messageAttachments,
        currentQuotes: quotesOfRow(message),
        mentionText: `@${member.accountName ?? member.name}`,
      }),
    );
    const result = await dispatchToHub(ctx, {
      userMessageId: messageId,
      session,
      seats: claudeOutstanding,
      currentContent: message.content,
      executionIds: new Map([...executions.entries()].map(([id,row])=>[id,row.id])),
      messageRevision: message.revision ?? 1,
      assemblies: new Map(
        hubAssemblies.map((entry) => [
          entry.memberId as number,
          entry,
        ]),
      ),
    });
    for (const entry of hubAssemblies) {
      const entryLevel = entry.trimNote.includes("仅问题派发")
        ? 2
        : entry.trimNote.includes("精简派发")
          ? 1
          : 0;
      if (
        entry.memberId !== null &&
        entryLevel > 0 &&
        result.dispatched.some((seat) => seat.id === entry.memberId)
      ) {
        await markHubLevel(ctx, entry.memberId, entryLevel as HubDispatchLevel).catch(
          () => undefined,
        );
      }
    }
    // Refresh the snapshot so the preview shows this dispatch.
    const snapshot = parseContextSnapshot(message.contextSnapshot);
    const merged = [
      ...snapshot.filter(
        (entry) =>
          !hubAssemblies.some(
            (hub) => hub.memberId === entry.memberId,
          ),
      ),
      ...hubAssemblies,
    ];
    await db
      .update(schema.messages)
      .set({ contextSnapshot: JSON.stringify(merged) })
      .where(eq(schema.messages.id, message.id));
    dispatched = result.dispatched;
    for (const entry of result.failed) hubFailedIds.add(entry.member.id);
    for (const seat of result.missing) hubFailedIds.add(seat.id);
    if (result.failed.length > 0 || result.missing.length > 0) {
      const names = [
        ...result.failed.map((entry) => seatLabel(entry.member)),
        ...result.missing.map(seatLabel),
      ].join("、");
      await db.insert(schema.messages).values({
        sessionId: session.id,
        senderType: "system",
        memberId: null,
        senderName: "系统",
        content: `重新发送时 Hub 直发给 ${names} 没成功${result.failed[0] ? `（${result.failed[0].error}）` : "（Hub 里没找到对应成员）"}。为避免重复派活没有改走总管中转，稍后再点一次「重新发送」可只补这几位。`,
        targetMemberIds: "[]",
        hostStatus: null,
        replyToId: messageId,
      });
    }
  } catch (error) {
    const note = await noteHubError(ctx, error);
    await db
      .update(schema.messages)
      .set({ hostStatus: "failed" })
      .where(eq(schema.messages.id, messageId));
    ctx.invalidateQueries();
    throw new Error(`Hub 直发失败：${note}`);
  }
}
const managerTargets = outstanding.filter(
  (member) =>
    !dispatched.some((seat) => seat.id === member.id) &&
    !hubFailedIds.has(member.id) &&
    !inFlightDirectIds.has(member.id) &&
    (viaManager ||
      !directOutstanding.some((seat) => seat.id === member.id)),
);
let notified =
  dispatched.length > 0 ||
  inFlightDirectIds.size > 0 ||
  (!viaManager && directOutstanding.length > 0);
if (managerTargets.length > 0) {
  notified =
    (await notifyManager(
      ctx,
      messageId,
      session ? { id: session.id, title: session.title } : null,
      managerTargets,
      `roundtable-dispatch-${messageId}-retry-${Date.now()}`,
    )) || notified;
}
const hostStatus = notified ? ("pending" as const) : ("failed" as const);
if (!notified) {
  await db
    .update(schema.messages)
    .set({ hostStatus: "failed" })
    .where(eq(schema.messages.id, messageId));
}
ctx.invalidateQueries();
return { hostStatus };
}


type SendArgs = {
  sessionId: number;
  content: string;
  targetMemberIds: number[];
  attachmentIds: number[];
  quoteMessageId: number | null;
  quoteExcerpt: string;
  // 多引用（优先于上面单引用字段）：全部条目逐条校验落库。
  quotes?: QuoteRef[];
  roundKind: "" | "review" | "synthesis" | "steer" | "template" | "chain" | "discussion";
  // 流水线内部发送的单步消息：不再按链解析（步骤内容里可能带
  // 上一步成果全文，不能误切）。
  chainStep?: boolean;
  // 流水线步骤防重引用：用户消息 source_key 与 Hub/直连派发行
  // 都带 (chainStepId, chainAttempt)，同一次尝试并发执行只落
  // 一条消息、派发一次。
  chainStepId?: number;
  chainAttempt?: number;
  // 接力判定：auto 按 @ 位置自动识别（连续 @ 并行、隔着指令
  // 接力）；relay / parallel 是用户在预览处手动纠正，以用户为准。
  chainMode?: ChainMode;
  // 排队发送幂等键 queued:<id>：sending 认领者崩溃回收后重发
  // 只返回已落库的那条，不重复派发。
  clientRequestKey?: string;
  // 技能包：skillId 为 /skill 手动指定（优先），skillAuto=false
  // 表示用户在预览处关掉了自动匹配；skillMatchText 是自动匹配
  // 只看的指令文本（链步骤只看该步指令，不看上一步成果全文）。
  skillId?: number | null;
  skillAuto?: boolean;
  skillMatchText?: string;
  // 流水线步骤 @模型名钉住的当次模型（chainStep 时正文不再解析
  // @ 提及，模型钉选从这里传，不靠正文里的 @模型名写法）。
  modelOverride?: string | null;
  // 自主讨论强制完整上下文：成员必须看到主持人开场与彼此发言，
  // 不受会话发送范围（仅问题/仅成员）影响；范围设置本身不改。
  contextScopeOverride?: ContextScope;
  sourceQueuedSendId?: number | null;
  planId?: number | null;
  planStepId?: number | null;
  budgetTokens?: number | null;
  costConfirmed?: boolean;
};

// 发送一条用户消息的完整逻辑（sendMessage action 与服务端排队
// 自动发出共用同一条路径：组装、Hub 直发、直连派发、中转排队、
// 超窗保护、自动压缩触发都在这里，排队发出与手动发送无区别）。
async function performSend(
  ctx: Ctx,
  args: SendArgs,
): Promise<{
  messageId: number;
  sessionId: number;
  targetMemberIds: number[];
  hostStatus: z.infer<typeof hostStatusSchema> | null;
}> {
      const db = ctx.db<typeof schema>();
      // 流水线同一次尝试已发出过（并发推进撞车）：直接返回已有
      // 消息，绝不重复派发烧额度。
      const rawClientKey = args.clientRequestKey?.trim() || null;
      const isInternalKey = rawClientKey?.startsWith("queued:") || rawClientKey?.startsWith("discussion:") || rawClientKey?.startsWith("plan:");
      const chainSourceKey =
        args.chainStepId !== undefined && args.chainAttempt !== undefined
          ? `chain-step:${args.chainStepId}:attempt:${args.chainAttempt}`
          : rawClientKey
            ? isInternalKey ? rawClientKey : `client:${args.sessionId}:${rawClientKey}`
            : null;
      const sendRequestHash = requestHashOf({
        sessionId: args.sessionId, content: args.content, targetMemberIds: args.targetMemberIds,
        attachmentIds: args.attachmentIds, quotes: args.quotes ?? [], quoteMessageId: args.quoteMessageId,
        quoteExcerpt: args.quoteExcerpt, roundKind: args.roundKind, chainMode: args.chainMode ?? "auto",
        skillId: args.skillId ?? null, skillAuto: args.skillAuto ?? true,
      });
      if (chainSourceKey) {
        const [existing] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.sourceKey, chainSourceKey))
          .limit(1);
        if (existing) {
          if (existing.requestHash && existing.requestHash !== sendRequestHash) {
            throw new Error("同一个发送请求 ID 对应了不同内容，已拒绝重复提交；请重新发送。");
          }
          return {
            messageId: existing.id,
            sessionId: existing.sessionId ?? args.sessionId,
            targetMemberIds: parseTargetIds(existing.targetMemberIds),
            hostStatus: existing.hostStatus,
          };
        }
        const [existingChain] = await db.select().from(schema.chainRuns).where(
          args.sourceQueuedSendId
            ? eq(schema.chainRuns.sourceQueuedSendId, args.sourceQueuedSendId)
            : and(eq(schema.chainRuns.sessionId, args.sessionId), eq(schema.chainRuns.sourceClientKey, chainSourceKey)),
        ).limit(1);
        if (existingChain) {
          const [firstStep] = await db.select().from(schema.chainSteps).where(eq(schema.chainSteps.chainId, existingChain.id)).orderBy(asc(schema.chainSteps.id)).limit(1);
          if (firstStep?.userMessageId) {
            const [firstMessage] = await db.select().from(schema.messages).where(eq(schema.messages.id, firstStep.userMessageId)).limit(1);
            if (firstMessage) return { messageId: firstMessage.id, sessionId: args.sessionId, targetMemberIds: parseTargetIds(firstMessage.targetMemberIds), hostStatus: firstMessage.hostStatus };
          }
          // 父链已认领但首步消息尚未落库：推进一次后返回占位状态，避免再建父链。
          await advanceChains(ctx).catch(backgroundError("接力恢复推进", 0));
          const [stepAfter] = await db.select().from(schema.chainSteps).where(eq(schema.chainSteps.chainId, existingChain.id)).orderBy(asc(schema.chainSteps.id)).limit(1);
          if (stepAfter?.userMessageId) return { messageId: stepAfter.userMessageId, sessionId: args.sessionId, targetMemberIds: [stepAfter.memberId], hostStatus: "pending" };
          throw new Error("这条接力已在恢复中，请稍后刷新，不要重复发送。");
        }
      }
      const session = await loadSession(ctx, args.sessionId);
      const members = await loadMembers(ctx);
      const aiMembers = members.filter((member) => member.kind === "ai");
      const host = aiMembers.find((member) => member.isHost);
      const userSeat = members.find((member) => member.kind === "user");

      // 链式流水线：按 @ 位置识别为接力时按链执行（用户编排、
      // 总管不插手）；连续 @ 并行、普通消息完全走原路径。手动
      // 切换以 chainMode 为准。
      if (!args.chainStep) {
        const parsedChain = parseChain(
          args.content,
          members,
          args.chainMode ?? "auto",
        );
        if (parsedChain) return startChain(ctx, args, parsedChain);
      }

      // 附件：必须是本会话刚上传、还没绑消息的；数量与总量上限校验。
      let attachmentRows: AttachmentRow[] = [];
      if (args.attachmentIds.length > 0) {
        attachmentRows = await db
          .select()
          .from(schema.attachments)
          .where(inArray(schema.attachments.id, args.attachmentIds))
          .orderBy(asc(schema.attachments.id));
        if (
          attachmentRows.length !== args.attachmentIds.length ||
          attachmentRows.some(
            (row) => row.messageId !== null || row.sessionId !== session.id,
          )
        ) {
          throw new Error("有附件没找到或已经发过了，请移除后重新添加");
        }
        const totalBytes = attachmentRows.reduce(
          (sum, row) => sum + row.sizeBytes,
          0,
        );
        if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
          throw new Error("附件总大小上限 20MB，请减少几个文件再发");
        }
      }
      if (!args.content && attachmentRows.length === 0) {
        throw new Error("先写点什么再发送");
      }
      // 多引用回复：每条被引用消息必须在本会话里；摘录优先用用户
      // 选中的文字，没传就取原消息正文开头（纯图片消息用文件名
      // 说明）。同消息同摘录去重，上限 MAX_QUOTES 条。
      const quoteInputs: QuoteRef[] = (
        args.quotes && args.quotes.length > 0
          ? args.quotes
          : args.quoteMessageId !== null
            ? [
                {
                  messageId: args.quoteMessageId,
                  senderName: "",
                  excerpt: args.quoteExcerpt,
                },
              ]
            : []
      ).slice(0, MAX_QUOTES);
      const quotes: QuoteRef[] = [];
      if (quoteInputs.length > 0) {
        const quotedRows = await db
          .select()
          .from(schema.messages)
          .where(
            inArray(
              schema.messages.id,
              [...new Set(quoteInputs.map((input) => input.messageId))],
            ),
          );
        const quotedById = new Map(quotedRows.map((row) => [row.id, row]));
        const seenQuotes = new Set<string>();
        for (const input of quoteInputs) {
          const quoted = quotedById.get(input.messageId);
          if (!quoted || quoted.sessionId !== session.id) {
            throw new Error("有被引用的消息不在这个会话里，请取消那条引用再发");
          }
          let excerpt = input.excerpt.trim();
          if (!excerpt) excerpt = quoted.content.trim().slice(0, 300);
          if (!excerpt) {
            const quotedAttachments = (
              await loadAttachmentsByMessage(ctx, [quoted.id], false)
            ).get(quoted.id) ?? [];
            excerpt =
              quotedAttachments.length > 0
                ? `[附件] ${quotedAttachments.map((a) => a.filename).join("、")}`
                : "（空消息）";
          }
          const resolved: QuoteRef = {
            messageId: quoted.id,
            senderName: quoted.senderName,
            excerpt: excerpt.slice(0, 1000),
          };
          const key = `${resolved.messageId}:${resolved.excerpt}`;
          if (seenQuotes.has(key)) continue;
          seenQuotes.add(key);
          quotes.push(resolved);
        }
      }
      const quote: QuoteRef | null = quotes[0] ?? null;
      const currentAttachments: AttachmentInfo[] = [];
      for (const row of attachmentRows) {
        currentAttachments.push(await toAttachment(ctx, row, true));
      }

      // 流水线步骤与互评/综合轮的目标由编排指定（targetMemberIds
      // 权威），正文绝不重新解析 @ 提及：步骤正文里嵌着上一步
      // 成员的回复全文，成员在回复里写的 @某某（实证：Gemini
      // 结尾写「@Muse 执行一号…」）不是用户的调用，解析了会把
      // 没被叫的成员也派上活、重复烧额度。普通用户消息照常
      // 解析 @，@ 指定优先于回复者选择。
      const explicitTargets =
        args.chainStep === true ||
        args.roundKind === "review" ||
        args.roundKind === "synthesis" ||
        args.roundKind === "discussion";
      const mentioned = explicitTargets
        ? []
        : mentionedTargets(args.content, members);
      const modelOverrides = new Map<number, string>();
      for (const entry of mentioned) {
        if (entry.modelOverride) {
          modelOverrides.set(entry.member.id, entry.modelOverride);
        }
      }
      if (args.chainStep && args.modelOverride) {
        for (const id of args.targetMemberIds) {
          const member = resolveMember(members, id);
          // 步骤排队期间该模型被停用了就不钉选，退回会话选择，
          // 与 @停用模型名不触发的规则一致。
          if (
            member &&
            parseModelOptions(member).some(
              (option) =>
                option.enabled && option.modelName === args.modelOverride,
            )
          ) {
            modelOverrides.set(member.id, args.modelOverride);
          }
        }
      }
      let targets: MemberRow[];
      if (mentioned.length > 0) {
        targets = mentioned.map((entry) => entry.member);
      } else {
        const selectedById = new Map<number, MemberRow>();
        for (const id of args.targetMemberIds) {
          const resolved = resolveMember(members, id);
          if (resolved && resolved.kind === "ai" && !resolved.hidden) {
            selectedById.set(resolved.id, resolved);
          }
        }
        const selected = [...selectedById.values()];
        // A 1v1 direct session defaults to its member, never the host.
        const directMember = session.directMemberId
          ? resolveMember(members, session.directMemberId)
          : undefined;
        targets =
          selected.length > 0
            ? selected
            : directMember && !directMember.hidden
              ? [directMember]
              : host
                ? [host]
                : [];
      }
      // Snapshot the model chosen for each called member right now:
      // an @GLM-5.3-style pin wins, else the persisted picker choice.
      const sessionSelections = parseTargetModels(session.modelSelections);
      const targetModels: Record<string, string> = {};
      for (const target of targets) {
        if (parseModelOptions(target).length === 0) continue;
        const sessionChoice = sessionSelections[String(target.id)];
        targetModels[String(target.id)] =
          modelOverrides.get(target.id) ??
          (sessionChoice &&
          parseModelOptions(target).some(
            (option) => option.enabled && option.modelName === sessionChoice,
          )
            ? sessionChoice
            : selectedModelOf(target));
      }
      const snapshotOf = (member: MemberRow): MemberRow =>
        withModelSnapshot(member, targetModels[String(member.id)]);

      // Reachable members (host + Hub executors + connected external
      // models like DeepSeek) go through the dispatch queue; a disabled
      // member cannot be dispatched to.
      const queuedTargets = targets.filter(
        (member) => isReachableSeat(member) && member.enabled,
      );
      const queued = queuedTargets.length > 0;
      // 技能包解析：只对外部文本座位生效（Muse 自带技能、生图
      // 不吃 system）。手动指定优先；自动匹配看指令文本，互评/
      // 综合轮不自动套技能（内容是成员原话，易误触发），手动
      // 指定照常。没有外部文本目标时不加载、不在消息上标注。
      const hasExternalTextTarget = queuedTargets.some(
        (member) => isExternalConnected(member) && !isImageSeat(member),
      );
      const resolvedSkill = hasExternalTextTarget
        ? resolveSkill(await loadSkills(ctx), {
            skillId: args.skillId ?? null,
            skillAuto:
              args.roundKind === "review" ||
              args.roundKind === "synthesis" ||
              args.roundKind === "discussion"
                ? false
                : args.skillAuto,
            matchText: args.skillMatchText ?? args.content,
          })
        : null;
      const attachmentClaimKey = attachmentRows.length > 0 ? `claim:${Date.now()}:${Math.random().toString(36).slice(2, 12)}` : null;
      if (attachmentClaimKey) {
        const claimed = await db.update(schema.attachments).set({ claimKey: attachmentClaimKey, claimedAt: new Date() }).where(and(
          inArray(schema.attachments.id, attachmentRows.map((row) => row.id)),
          isNull(schema.attachments.messageId), eq(schema.attachments.sessionId, session.id),
          or(isNull(schema.attachments.claimKey), lt(schema.attachments.claimedAt, new Date(Date.now() - 10 * 60_000))),
        )).returning({ id: schema.attachments.id });
        if (claimed.length !== attachmentRows.length) {
          await db.update(schema.attachments).set({ claimKey: null, claimedAt: null }).where(eq(schema.attachments.claimKey, attachmentClaimKey));
          throw new Error("有附件已被另一条消息发送，请移除后重新添加");
        }
      }
      let inserted: MessageRow | undefined;
      try {
        [inserted] = await db
          .insert(schema.messages)
          .values({
            sessionId: session.id,
            senderType: "user",
          memberId: userSeat?.id ?? null,
          senderName: userSeat?.name ?? "Wang",
          content: args.content,
          targetMemberIds: JSON.stringify(targets.map((member) => member.id)),
          targetModels: JSON.stringify(targetModels),
          hostStatus: queued ? "pending" : null,
          replyToId: null,
          quoteMessageId: quote?.messageId ?? null,
          quoteSenderName: quote?.senderName ?? "",
          quoteExcerpt: quote?.excerpt ?? "",
          quotesJson: quotes.length > 0 ? JSON.stringify(quotes) : "",
          roundKind: args.roundKind,
            // 工具开关快照：直连/中转/重试都按发送时这一份。
            toolsEnabled: session.toolsEnabled,
            skillId: resolvedSkill?.id ?? null,
            skillName: resolvedSkill?.name ?? "",
            sourceKey: chainSourceKey,
            clientRequestKey: rawClientKey && !isInternalKey ? rawClientKey : null,
            requestHash: sendRequestHash,
            revision: 1,
            chainStepId: args.chainStepId ?? null,
            chainAttempt: args.chainAttempt ?? null,
          })
          .returning();
      } catch (error) {
        // source_key 唯一索引撞车 = 并发推进已先发出同一步，
        // 返回那条、不再派发。
        if (attachmentClaimKey) await db.update(schema.attachments).set({ claimKey: null, claimedAt: null }).where(eq(schema.attachments.claimKey, attachmentClaimKey)).catch(() => undefined);
        if (chainSourceKey) {
          const [existing] = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.sourceKey, chainSourceKey))
            .limit(1);
          if (existing) {
            if (existing.requestHash && existing.requestHash !== sendRequestHash) throw new Error("同一个发送请求 ID 对应了不同内容，已拒绝重复提交；请重新发送。");
            return {
              messageId: existing.id,
              sessionId: existing.sessionId ?? args.sessionId,
              targetMemberIds: parseTargetIds(existing.targetMemberIds),
              hostStatus: existing.hostStatus,
            };
          }
        }
        throw error;
      }
      if (!inserted) throw new Error("消息没能存下来，请再试一次");
      if (attachmentRows.length > 0) {
        // 条件绑定：并发发送抢同一附件时只有一个能绑上，输家
        // 明确报错而不是把附件从赢家消息上抢走。
        const bound = await db
          .update(schema.attachments)
          .set({ messageId: inserted.id, claimKey: null, claimedAt: null })
          .where(and(eq(schema.attachments.claimKey, attachmentClaimKey ?? ""), isNull(schema.attachments.messageId), eq(schema.attachments.sessionId, session.id)))
          .returning({ id: schema.attachments.id });
        if (bound.length !== attachmentRows.length) {
          await db.batch([
            db.update(schema.attachments).set({ messageId: null, claimKey: null, claimedAt: null }).where(eq(schema.attachments.messageId, inserted.id)),
            db.delete(schema.messages).where(eq(schema.messages.id, inserted.id)),
          ]);
          throw new Error("有附件已被另一条消息发送，请移除后重新添加");
        }
      }

      // 上下文快照：所有被叫座位（外部模型 + 三个 Muse）走同一套
      // 上下文管理组装并存快照（发送预览 + 队列/派发原样使用）：
      // 同一发送范围、置顶 + 摘要 + 最近原文 + 引用 + 附件，问题
      // 永远原文。Muse 座位的组装是实际发进 Hub 的全文（超 Hub
      // 长度上限时按摘要优先裁剪并标注）。
      const externalQueued = queuedTargets.filter((member) =>
        isExternalConnected(member),
      );
      let contextAssemblies: Assembly[] = [];
      // 组装完成时刻（延迟分步时间戳）：组装段结束时刷新，
      // 随派发落 hub_dispatches.assembled_at 供复测拆段。
      let assembledAt = new Date();
      let sessionHistory: (MessageRow & { attachments: AttachmentInfo[] })[] =
        [];
      const globalContext = await loadGlobalContext(ctx);
      if (queuedTargets.length > 0) {
        sessionHistory = (await loadSessionHistory(ctx, session.id)).filter(
          (row) => row.id !== inserted.id,
        );
        const hubLevels = await hubDispatchLevels(
          ctx,
          queuedTargets.filter(isClaudeSeat).map((member) => member.id),
        );
        const { plans: hubPlans, levels: hubEffectiveLevels } =
          await hubDispatchPlans(
            ctx,
            session,
            queuedTargets.filter(isClaudeSeat).map((member) => member.id),
            {
              globalContext,
              currentMessageId: inserted.id,
              levels: hubLevels,
            },
          );
        const hubIdentityForce = await identityDocForceIds(
          ctx,
          session.id,
          queuedTargets.filter(isClaudeSeat),
          members,
        );
        // 账本接管外部组装；讨论/互评/综合轮需要彼此完整发言，
        // 不叠加账本尾巴裁剪（轮次本身有界）。回滚 legacy 时全旧。
        const ledgerAssembly =
          (await loadContextAssemblyMode(ctx)) === "ledger" &&
          args.roundKind !== "discussion" &&
          args.roundKind !== "review" &&
          args.roundKind !== "synthesis";
        contextAssemblies = queuedTargets.map((member) =>
          isClaudeSeat(member)
            ? assembleHubContext(session, sessionHistory, {
                level: hubEffectiveLevels.get(member.id) ?? 0,
                hubPlan: hubPlans.get(member.id),
                identityDocForce: hubIdentityForce.has(member.id),
                scope: args.contextScopeOverride,
                roster: members,
                targetMember: snapshotOf(member),
                currentContent: args.content,
                currentSenderName: userSeat?.name ?? "Wang",
                currentAttachments,
                currentQuote: quote,
                currentQuotes: quotes,
                mentionText: `@${member.accountName ?? member.name}`,
                globalContext,
              })
            : assembleContext(session, sessionHistory, {
                scope: args.contextScopeOverride ?? session.contextScope,
                targetMemberId: member.id,
                targetMemberName: vendorName(member),
                currentContent: args.content,
                currentSenderName: userSeat?.name ?? "Wang",
                currentAttachments,
                currentQuote: quote,
                currentQuotes: quotes,
                vision: visionSupportOf(member),
                globalContext,
                windowTokens: contextWindowOf(
                  snapshotOf(member),
                  targetModels[String(member.id)],
                ),
                calibrationFactor: member.usageCalibration,
                identity: isImageSeat(member)
                  ? undefined
                  : identityInjection(snapshotOf(member), members, {
                      modelName:
                        targetModels[String(member.id)] ??
                        selectedModelOf(member),
                      sessionTitle: session.title,
                      direct: session.directMemberId === member.id,
                    }),
                skill: isImageSeat(member) ? null : resolvedSkill,
                ledger: ledgerAssembly,
              }),
        );
        // 生图座位快照只存实际发给生图 API 的提炼 prompt，
        // 不存会话原文（预览可核对，见 imageSeatAssembly）。
        contextAssemblies = contextAssemblies.map((entry, index) => {
          const member = queuedTargets[index];
          return member && isImageSeat(member)
            ? imageSeatAssembly(
                entry,
                sessionHistory,
                args.content,
                quote?.excerpt ?? "",
                quote?.messageId ?? null,
                quotes,
              )
            : entry;
        });
        // 回读原文已补进这次组装：派发成功后再清空待回读
        // （见下方 effectiveTargets 处），派发失败/超窗拦发时
        // 保留，下一次发送还能补，不丢。
        await db
          .update(schema.messages)
          .set({
            contextScope: args.contextScopeOverride ?? session.contextScope,
            contextSnapshot: JSON.stringify(contextAssemblies),
            contextEstimatedTokens: Math.max(
              ...contextAssemblies.map((entry) => entry.estimatedTokens),
            ),
          })
          .where(eq(schema.messages.id, inserted.id));
        assembledAt = new Date();
        // 上下文账本影子记录（只记录不生效）：后台执行不阻塞发送
        // 返回，失败只记日志。
        void recordContextLedgerShadow(ctx, {
          session,
          userMessageId: inserted.id,
          history: sessionHistory,
          members: queuedTargets,
          assemblies: contextAssemblies,
          modelOf: (member) =>
            targetModels[String(member.id)] ?? selectedModelOf(member),
        }).catch(backgroundError("上下文账本影子记录", undefined));
      }

      // 超窗保护（叠加层，不改用户阈值）：校准后估算超过该成员
      // 登记窗口 92% 的外部文本座位这次不硬发——硬发只会超窗报错
      // 或烧大额 token。消息已保存，系统提示说明，并立即请求压缩；
      // 摘要回来后重新发送，或改「仅问题」范围立刻发。Hub 座位有
      // 自己的裁剪，不在此列；生图不发对话上下文，也不在此列。
      const executions = await createExecutions(ctx, {
        message: inserted, members: queuedTargets, assemblies: contextAssemblies,
        planId: args.planId ?? null, planStepId: args.planStepId ?? null,
        chainStepId: args.chainStepId ?? null,
      });
      const reservedThisSend = [...executions.values()].reduce((sum, row) => sum + row.reservedTokens, 0);
      const budgetLimit = args.budgetTokens ?? session.costBudgetTokens ?? null;
      let budgetBlocked = false;
      if (budgetLimit !== null && !args.costConfirmed && reservedThisSend > 0) {
        const [usageRow] = await db.all<{ total: number }>(sql`SELECT COALESCE(SUM(usage_total_tokens),0) AS total FROM messages WHERE session_id = ${session.id} AND superseded_at IS NULL`);
        const [activeRow] = await db.all<{ total: number }>(sql`SELECT COALESCE(SUM(reserved_tokens),0) AS total FROM message_executions WHERE session_id = ${session.id} AND status IN ('pending','processing') AND user_message_id <> ${inserted.id}`);
        const already = (usageRow?.total ?? 0) + (activeRow?.total ?? 0);
        budgetBlocked = args.budgetTokens != null ? reservedThisSend > budgetLimit : already + reservedThisSend > budgetLimit;
        if (budgetBlocked) {
          for (const row of executions.values()) await settleExecution(ctx, row.id, "failed", { error: "成本预算不足，已暂停派发" });
          await db.insert(schema.messages).values({
            sessionId: session.id, senderType: "system", memberId: null, senderName: "系统",
            content: `成本控制已暂停这次派发：预计预留约 ${reservedThisSend.toLocaleString()} token，预算上限 ${budgetLimit.toLocaleString()} token${args.budgetTokens == null ? `，本会话已用/已预留约 ${already.toLocaleString()} token` : ""}。消息已保存；提高预算或确认追加后再重新发送，已发出的外部操作与费用不会因暂停而回滚。`,
            targetMemberIds: "[]", hostStatus: null, replyToId: inserted.id,
          });
          await db.update(schema.messages).set({ hostStatus: "failed" }).where(eq(schema.messages.id, inserted.id));
        }
      }
      const overWindow = new Map<number, { window: number; calibrated: number }>();
      for (const entry of contextAssemblies) {
        if (entry.memberId === null || entry.windowTokens === null) continue;
        const member = externalQueued.find((row) => row.id === entry.memberId);
        if (!member || isImageSeat(member)) continue;
        if (entry.calibratedEstimatedTokens > entry.windowTokens * 0.92) {
          overWindow.set(member.id, {
            window: entry.windowTokens,
            calibrated: entry.calibratedEstimatedTokens,
          });
        }
      }
      if (overWindow.size > 0) {
        const names = [...overWindow.entries()]
          .map(([memberId, info]) => {
            const member = externalQueued.find((row) => row.id === memberId);
            return `${member ? vendorName(member) : "成员"}（校准估算约 ${Math.round(info.calibrated / 1000)}k，登记窗口约 ${Math.round(info.window / 1000)}k）`;
          })
          .join("、");
        await db.insert(schema.messages).values({
          sessionId: session.id,
          senderType: "system",
          memberId: null,
          senderName: "系统",
          content: `上下文已接近窗口上限，这次没有硬发给 ${names}，避免超窗报错或烧大额 token。已请求总管压缩早期对话，摘要生成后重新发送即可；或把发送范围改成「仅问题」立刻发。其他被叫成员不受影响。`,
          targetMemberIds: "[]",
          hostStatus: null,
          replyToId: inserted.id,
        });
      }

      for (const memberId of overWindow.keys()) {
        const row = executions.get(memberId);
        if (row) await settleExecution(ctx, row.id, "failed", { error: "上下文接近窗口上限，未硬发" });
      }
      // 异步派发解耦（2026-12-20）：同步段只做落库+建派发记录
      // 就快速返回；Hub 派发（实测混派时 8–15 秒）与总管通知、
      // 结算放后台，与外部直连调用并行启动、互不等待——任一路
      // 线慢/失败不阻塞其他座位开始生成。认领/幂等/lease 语义
      // 不变：Hub 座位先落 processing 预认领行，重新发送撞活跃
      // 唯一索引不会重复派发，停止等待标失败后后台绝不发进 Hub。
      const claudeTargets = budgetBlocked ? [] : queuedTargets.filter((member) => isClaudeSeat(member));
      const hubConfig = await loadHubConfig(ctx);
      const directReady = hubConfigured(hubConfig);
      const externalTargets = queuedTargets.filter((member) =>
        isExternalConnected(member),
      );
      // API 直连座位：落派发行，前端等待轮询触发后端并行调用，
      // 发送本身不阻塞；没填 Key 的座位保持总管中转兜底。
      const directTargets = externalTargets.filter(
        (member) => !budgetBlocked && isApiDirectReady(member) && !overWindow.has(member.id),
      );
      const relayExternalTargets = externalTargets.filter(
        (member) => !budgetBlocked && !isApiDirectReady(member) && !overWindow.has(member.id),
      );
      for (const member of directTargets) {
        try {
          await db.insert(schema.directDispatches).values({
            userMessageId: inserted.id,
            sessionId: session.id,
            memberId: member.id,
            modelName:
              targetModels[String(member.id)] ?? selectedModelOf(member),
            status: "pending",
            executionId: executions.get(member.id)?.id ?? null,
            messageRevision: inserted.revision ?? 1,
            chainStepId: args.chainStepId ?? null,
            chainAttempt: args.chainAttempt ?? null,
          });
          await updateExecutionRoute(ctx, inserted.id, member.id, "api-direct", "pending");
        } catch (error) {
          // 流水线同一次尝试的直连派发已落行（唯一键撞车）：
          // 已有那行会执行，不重复落行重复调用。
          if (!chainSourceKey) throw error;
        }
      }
      if (directTargets.length > 0) {
        const directImage = directTargets.filter((member) =>
          isImageSeat(member),
        );
        const directText = directTargets.filter(
          (member) => !isImageSeat(member),
        );
        const parts: string[] = [];
        if (directText.length > 0) {
          parts.push(
            `直连调用 ${directText.map((member) => `${vendorName(member)} API`).join("、")}`,
          );
        }
        if (directImage.length > 0) {
          parts.push(
            `直连 ${directImage.map((member) => vendorName(member)).join("、")} 生成图片（约 20–30 秒）`,
          );
        }
        await db.insert(schema.messages).values({
          sessionId: session.id,
          senderType: "system",
          memberId: null,
          senderName: "系统",
          content: `已${parts.join("，并")}（并行调用，不经总管），谁先回复谁先显示在这里。`,
          targetMemberIds: "[]",
          hostStatus: null,
          replyToId: inserted.id,
        });
      }
      if (relayExternalTargets.length > 0) {
        const imageTargets = relayExternalTargets.filter((member) =>
          isImageSeat(member),
        );
        const textTargets = relayExternalTargets.filter(
          (member) => !isImageSeat(member),
        );
        const parts: string[] = [];
        if (imageTargets.length > 0) {
          parts.push(
            `等总管调用 ${imageTargets.map((member) => vendorName(member)).join("、")} 生成图片（约 20–30 秒），生成后图片会以各自身份显示在这里`,
          );
        }
        if (textTargets.length > 0) {
          parts.push(
            `总管会调用 ${textTargets
              .map((member) => `${vendorName(member)} API`)
              .join("、")}（还没填直连 Key，走总管中转），回复回来后会以各自身份显示在这里`,
          );
        }
        await db.insert(schema.messages).values({
          sessionId: session.id,
          senderType: "system",
          memberId: null,
          senderName: "系统",
          content: `已排队：${parts.join("；")}。`,
          targetMemberIds: "[]",
          hostStatus: null,
          replyToId: inserted.id,
        });
      }
      for (const target of targets) {
        if (target.isHost) continue;
        if (isReachableSeat(target) && target.enabled) continue;
        let note: string;
        if (!target.enabled) {
          note = `${target.name} 已停用，这条消息已保存在群里，启用后可继续。`;
        } else if (target.connectionStatus === "pending") {
          note = `${target.name} 尚未接入 API，这条消息已保存在群里，接入后可继续。`;
        } else {
          note = `${target.name} 暂时不能自动回复；消息已保存在群里。`;
        }
        await db.insert(schema.messages).values({
          sessionId: session.id,
          senderType: "system",
          memberId: target.id,
          senderName: "系统",
          content: note,
          targetMemberIds: "[]",
          hostStatus: null,
          replyToId: inserted.id,
        });
      }

      const preclaimIds = new Map<number, number>();
      const preclaimedSeats: MemberRow[] = [];
      const alreadyDispatchingSeats: MemberRow[] = [];
      if (claudeTargets.length > 0 && directReady) {
        for (const seat of claudeTargets) {
          try {
            const [claim] = await db
              .insert(schema.hubDispatches)
              .values({
                userMessageId: inserted.id,
                sessionId: session.id,
                memberId: seat.id,
                hubAgentId: 0,
                hubChannelId: 0,
                hubMessageId: 0,
                status: "processing",
                executionId: executions.get(seat.id)?.id ?? null,
                messageRevision: inserted.revision ?? 1,
                chainStepId: args.chainStepId ?? null,
                chainAttempt: args.chainAttempt ?? null,
              })
              .returning({ id: schema.hubDispatches.id });
            if (!claim) throw new Error("Hub 派发预认领失败");
            preclaimIds.set(seat.id, claim.id);
            preclaimedSeats.push(seat);
          } catch {
            // 撞活跃唯一索引 = 同一座位已有派发在途（并发发送/
            // 链重试）：不重复派发，结算按已派发计；核实不到活跃
            // 行则交给后台 dispatchToHub 自行认领/如实失败。
            const [active] = await db
              .select({ id: schema.hubDispatches.id })
              .from(schema.hubDispatches)
              .where(
                and(
                  eq(schema.hubDispatches.userMessageId, inserted.id),
                  eq(schema.hubDispatches.memberId, seat.id),
                  inArray(schema.hubDispatches.status, ["pending", "processing"]),
                ),
              )
              .limit(1)
              .catch(() => [undefined]);
            if (active) alreadyDispatchingSeats.push(seat);
            else preclaimedSeats.push(seat);
          }
        }
      }
      // An auto-named session takes its title from the first user message.
      if (isAutoTitle(session.title)) {
        const userMessages = await db
          .select({ id: schema.messages.id })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.sessionId, session.id),
              eq(schema.messages.senderType, "user"),
            ),
          );
        const userCount = userMessages.length;
        if (userCount >= 1) {
          const generated = titleFromContent(args.content);
          if (generated) {
            await db
              .update(schema.sessions)
              .set({ title: generated })
              .where(eq(schema.sessions.id, session.id));
            session.title = generated;
          }
        }
      }
      await touchSession(ctx, session.id);
      await db
        .update(schema.sessions)
        .set({ draftText: "" })
        .where(eq(schema.sessions.id, session.id));

      // 同步段结算口径：有座位在派发/生成就是 pending（后台
      // 结算会改 failed/null）；全部被超窗拦下或无人可派才 null。
      let hostStatus: z.infer<typeof hostStatusSchema> | null = budgetBlocked ? "failed" : queued ? "pending" : null;
      if (
        queued &&
        queuedTargets.length > 0 &&
        queuedTargets.every((member) => overWindow.has(member.id))
      ) {
        hostStatus = null;
        await db
          .update(schema.messages)
          .set({ hostStatus: null })
          .where(eq(schema.messages.id, inserted.id));
      }
      ctx.invalidateQueries();
      // 后台派发阶段：Hub 派发+总管通知+结算+压缩触发。直连
      // 调用同一时刻踢出并行跑，谁也不等谁。
      const runDispatchPhase = async (): Promise<void> => {
        let dispatchedSeats: MemberRow[] = [...alreadyDispatchingSeats];
        const stoppedIds = new Set<number>();
        let imageDeliveredCount = 0;
        let imageDeliveryFailedCount = 0;
        // Hub 里找不到成员 / 逐座位发送失败：不进总管中转（发送
        // 结果未知时中转会重复派活），移出结算集合并如实说明。
        const hubUndeliveredIds = new Set<number>();
        let dispatchError: string | null = null;
        if (preclaimedSeats.length > 0 && directReady) {
          try {
            const result = await dispatchToHub(ctx, {
              userMessageId: inserted.id,
              session,
              seats: preclaimedSeats,
              currentContent: args.content,
              preclaimIds,
              assemblies: new Map(
                contextAssemblies
                  .filter((entry) => entry.memberId !== null)
                  .map((entry) => [entry.memberId as number, entry]),
              ),
              chainStepId: args.chainStepId,
              chainAttempt: args.chainAttempt,
              executionIds: new Map([...executions.entries()].map(([id,row])=>[id,row.id])),
              messageRevision: inserted.revision ?? 1,
              assembledAt,
            });
            dispatchedSeats = [...alreadyDispatchingSeats, ...result.dispatched];
            for (const seat of result.stopped) stoppedIds.add(seat.id);
            imageDeliveredCount = result.imageDelivery.delivered;
            imageDeliveryFailedCount = result.imageDelivery.failed;
            for (const seat of result.missing) hubUndeliveredIds.add(seat.id);
            for (const entry of result.failed) {
              hubUndeliveredIds.add(entry.member.id);
            }
            if (result.failed.length > 0) {
              await db.insert(schema.messages).values({
                sessionId: session.id,
                senderType: "system",
                memberId: null,
                senderName: "系统",
                content: `Hub 直发给 ${result.failed.map((entry) => seatLabel(entry.member)).join("、")} 没成功（${result.failed[0]?.error ?? "发送失败"}）。为避免重复派活没有改走总管中转；其他被叫成员不受影响，稍后点「重新发送」可只补这几位。`,
                targetMemberIds: "[]",
                hostStatus: null,
                replyToId: inserted.id,
              });
            }
            if (result.missing.length > 0) {
              await db.insert(schema.messages).values({
                sessionId: session.id,
                senderType: "system",
                memberId: null,
                senderName: "系统",
                content: `Hub 里没找到 ${result.missing.map(seatLabel).join("、")} 对应的成员，这条没能直发给他们；请确认 Hub 军团里有这个账号。`,
                targetMemberIds: "[]",
                hostStatus: null,
                replyToId: inserted.id,
              });
            }
            if (imageDeliveryFailedCount > 0) {
              await db.insert(schema.messages).values({
                sessionId: session.id,
                senderType: "system",
                memberId: null,
                senderName: "系统",
                content: `有 ${imageDeliveryFailedCount} 张图片的原图文件没能交付给 Hub 成员（取图或上传 Hub 媒体失败）：成员可能只能看图、工作区里没有原图文件。需要以原图为参考生成时请先确认文件到位，不要按描述复刻。`,
                targetMemberIds: "[]",
                hostStatus: null,
                replyToId: inserted.id,
              });
            }
          } catch (error) {
            dispatchError = await noteHubError(ctx, error);
            // 派发整体抛错：预认领行不能永远 processing 卡住结算。
            for (const preclaimId of preclaimIds.values()) {
              await db
                .update(schema.hubDispatches)
                .set({ status: "failed", error: dispatchError, updatedAt: new Date() })
                .where(and(eq(schema.hubDispatches.id, preclaimId), eq(schema.hubDispatches.status, "processing"), eq(schema.hubDispatches.hubMessageId, 0)))
                .catch(() => undefined);
            }
          }
        }
        const relayTargets = claudeTargets.filter(
          (member) => !dispatchedSeats.some((seat) => seat.id === member.id),
        );
        if (dispatchedSeats.length > 0) {
          const slimDispatched = dispatchedSeats.filter((seat) =>
            contextAssemblies.some(
              (entry) =>
                entry.memberId === seat.id &&
                (entry.trimNote.includes("精简派发") ||
                  entry.trimNote.includes("仅问题派发")),
            ),
          );
          for (const seat of slimDispatched) {
            const entry = contextAssemblies.find(
              (item) => item.memberId === seat.id,
            );
            await markHubLevel(
              ctx,
              seat.id,
              entry?.trimNote.includes("仅问题派发") ? 2 : 1,
            ).catch(() => undefined);
          }
          await db.insert(schema.messages).values({
            sessionId: session.id,
            senderType: "system",
            memberId: null,
            senderName: "系统",
            content: `已直发 Hub 给 ${dispatchedSeats.map(seatLabel).join("、")}${slimDispatched.length > 0 ? `（${slimDispatched.map((seat) => seat.name).join("、")} 近期生成失败过，这次降级上下文派发）` : ""}，等他们回复后会以各自身份显示在这里。${imageDeliveredCount > 0 ? `其中 ${imageDeliveredCount} 张原图已随派发附到成员所在 Hub 频道，派发里带 hubctl fetch 命令+sha256，成员端到端取文件落工作区校验（不经第三方）。` : ""}`,
            targetMemberIds: "[]",
            hostStatus: null,
            replyToId: inserted.id,
          });
        }
        // 原图文件端到端交付（2026-12-20 改）：原图随派发附到
        // 成员所在 Hub 频道，派发文本带 hubctl fetch 命令+
        // sha256，成员凭自己的 scoped 凭证经 Hub agent-bridge
        // 下载落工作区。旧自动化（带图派发一律唤醒总管找下载
        // 渠道、曾自选第三方无密码分享）已删除：禁止任何第三
        // 方文件托管/无密码分享链接，没有 Wang 明确指令不得
        // 把文件传出我们自己的系统；普通看图聊天不触发转交，
        // 明确需要文件本体时派发文本才强指令先下载校验。
        if (dispatchError) {
          await db.insert(schema.messages).values({
            sessionId: session.id,
            senderType: "system",
            memberId: null,
            senderName: "系统",
            content: `Hub 直发失败：${dispatchError}。消息已保存在这里，修好连接后点「重新发送」。`,
            targetMemberIds: "[]",
            hostStatus: null,
            replyToId: inserted.id,
          });
        } else if (!directReady && relayTargets.length > 0) {
          await db.insert(schema.messages).values({
            sessionId: session.id,
            senderType: "system",
            memberId: null,
            senderName: "系统",
            content: `还没完成 Hub 直连设置，这条先由总管经 Muse Hub 转发给 ${relayTargets.map(seatLabel).join("、")}；在指挥台输入 Hub 管理员密码后，@谁就能直达谁。`,
            targetMemberIds: "[]",
            hostStatus: null,
            replyToId: inserted.id,
          });
        }
        let hostStatus: z.infer<typeof hostStatusSchema> | null = budgetBlocked
          ? "failed"
          : queued
            ? "pending"
            : null;
        // The manager is woken only for seats that were not dispatched
        // directly: external models without a saved key (manager relay via
        // secure connector) and, when Hub direct is not configured,
        // Muse seats. API-direct seats are called by this backend.
        for (const seat of dispatchedSeats) await updateExecutionRoute(ctx, inserted.id, seat.id, "hub", "processing");
        for (const memberId of stoppedIds) { const row = executions.get(memberId); if (row) await settleExecution(ctx, row.id, "cancelled", { error: "已停止等待" }); }
        for (const memberId of hubUndeliveredIds) { const row = executions.get(memberId); if (row) await settleExecution(ctx, row.id, "failed", { error: "Hub 未送达" }); }
        const managerTargets = queuedTargets.filter(
          (member) =>
            !budgetBlocked &&
            !overWindow.has(member.id) &&
            !hubUndeliveredIds.has(member.id) &&
            !stoppedIds.has(member.id) &&
            !dispatchedSeats.some((seat) => seat.id === member.id) &&
            !directTargets.some((seat) => seat.id === member.id) &&
            (!dispatchError || isExternalConnected(member)),
        );
        // 全部被叫座位都被超窗保护拦下：消息已保存等压缩，不挂队列。
        if (
          !budgetBlocked &&
          overWindow.size > 0 &&
          managerTargets.length === 0 &&
          dispatchedSeats.length === 0 &&
          directTargets.length === 0
        ) {
          hostStatus = null;
          await db
            .update(schema.messages)
            .set({ hostStatus: null })
            .where(eq(schema.messages.id, inserted.id));
        }
        if (
          (dispatchError &&
            managerTargets.length === claudeTargets.length &&
            externalTargets.length === 0) ||
          (hubUndeliveredIds.size > 0 &&
            dispatchedSeats.length === 0 &&
            directTargets.length === 0 &&
            managerTargets.length === 0 &&
            externalTargets.length === 0)
        ) {
          hostStatus = "failed";
          await db
            .update(schema.messages)
            .set({ hostStatus: "failed" })
            .where(eq(schema.messages.id, inserted.id));
        } else if (managerTargets.length > 0) {
          for (const member of managerTargets) await updateExecutionRoute(ctx, inserted.id, member.id, member.isHost ? "host" : isClaudeSeat(member) ? "hub-relay" : "relay", "processing");
          const notified = await notifyManager(
            ctx,
            inserted.id,
            { id: session.id, title: session.title },
            managerTargets.map(snapshotOf),
            `roundtable-dispatch-${inserted.id}`,
          );
          if (
            !notified &&
            dispatchedSeats.length === 0 &&
            directTargets.length === 0
          ) {
            hostStatus = "failed";
            await db
              .update(schema.messages)
              .set({ hostStatus: "failed" })
              .where(eq(schema.messages.id, inserted.id));
          }
        }

        // 超窗拦发的目标移出结算集合（等压缩后重发新消息）；
        // Hub 未送达（找不到成员/发送失败）保留在 targetMemberIds
        // 里：失败派发行让结算不被永久阻塞，「重新发送」也能只
        // 补这几位。系统提示已说明谁没发、为什么。
        const effectiveTargetIds = [
          ...new Set([
            ...dispatchedSeats.map((member) => member.id),
            ...directTargets.map((member) => member.id),
            ...managerTargets.map((member) => member.id),
            ...hubUndeliveredIds,
          ]),
        ];
        if (effectiveTargetIds.length !== targets.length) {
          await db
            .update(schema.messages)
            .set({ targetMemberIds: JSON.stringify(effectiveTargetIds) })
            .where(eq(schema.messages.id, inserted.id));
        }
        if (
          effectiveTargetIds.length > 0 &&
          contextAssemblies.some((entry) => entry.recallMessageIds.length > 0)
        ) {
          await db
            .update(schema.sessions)
            .set({ recallMessageIds: "[]", updatedAt: new Date() })
            .where(eq(schema.sessions.id, session.id));
          session.recallMessageIds = "[]";
        }

        // 超过压缩阈值且还没有摘要在生成：自动请求总管压缩早期对话
        // （这次仍按上面组装的上下文发送，下次起摘要 + 最近原文）。
        // 生图调用不发对话上下文给生图 API，不参与压缩触发。
        const textAssemblies = contextAssemblies.filter((entry) => {
          const member = externalQueued.find((row) => row.id === entry.memberId);
          return member !== undefined && !isImageSeat(member);
        });
        const maxAssembledTokens =
          textAssemblies.length > 0
            ? Math.max(
                ...textAssemblies.map((entry) => entry.calibratedEstimatedTokens),
              )
            : 0;
        // 有效压缩线 = min(用户压缩阈值, 所选成员最小登记窗口的
        // 80%)：窗口感知是叠加保护，用户阈值本身不改；超窗拦发时
        // 无条件请求压缩。
        const minWindow = textAssemblies.reduce<number | null>(
          (min, entry) =>
            entry.windowTokens !== null &&
            (min === null || entry.windowTokens < min)
              ? entry.windowTokens
              : min,
          null,
        );
        const effectiveCompactTokens =
          minWindow !== null
            ? Math.min(
                session.contextCompactTokens,
                Math.floor(minWindow * 0.8),
              )
            : session.contextCompactTokens;
        if (
          textAssemblies.length > 0 &&
          session.contextScope !== "question" &&
          (session.summaryStatus !== "pending" ||
            !session.summaryRequestedAt ||
            Date.now() - session.summaryRequestedAt.getTime() >
              30 * 60_000) &&
          (maxAssembledTokens >= effectiveCompactTokens ||
            overWindow.size > 0 ||
            // 账本已省略更早原文且摘要还没覆盖到省略点：请求总管
            // 把省略段增量并入摘要，下次起省略段有摘要兜底。
            textAssemblies.some(
              (entry) =>
                entry.ledgerOmittedUpToMessageId !== null &&
                (session.summaryUpToMessageId ?? 0) <
                  entry.ledgerOmittedUpToMessageId,
            ))
        ) {
          const cutoff = compactionCutoff(
            session,
            [...sessionHistory, inserted],
            "auto",
          );
          if (cutoff) {
            await db
              .update(schema.sessions)
              .set({
                summaryStatus: "pending",
                summaryRequestedUpToMessageId: cutoff.upToMessageId,
                summaryRequestedAt: new Date(),
                summaryRequestId: `summary:${session.id}:${cutoff.upToMessageId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
                summarySourceRevision: (session.summarySourceRevision ?? 0) + 1,
                updatedAt: new Date(),
              })
              .where(eq(schema.sessions.id, session.id));
            void notifyConsole(
              ctx,
              `AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）会话「${session.title}」（sessionId: ${session.id}）的上下文校准估算已达约 ${maxAssembledTokens} token，超过有效压缩线 ${effectiveCompactTokens}（用户阈值 ${session.contextCompactTokens}${minWindow !== null ? `，所选成员最小登记窗口约 ${Math.round(minWindow / 1000)}k` : ""}），已自动请求压缩早期对话。请用 listPendingMessages 读取 pendingCompactions 里该会话要压缩的消息原文与已有摘要，增量更新摘要：${STRUCTURED_SUMMARY_INSTRUCTION}丢弃寒暄与已被推翻的中间过程，不要编造原文没有的内容，也不要重复置顶背景与全局圆桌背景。生成后调用 saveContextSummary（sessionId 传 ${session.id}，summary 传摘要全文，upToMessageId 传 pendingCompactions 给出的 upToMessageId）写回。原始消息不会被删，压缩只影响之后发给外部模型的上下文。`,
              `roundtable-compact-${session.id}-${cutoff.upToMessageId}`,
            ).catch(backgroundError("压缩请求通知总管", false));
          }
        }
        void hostStatus;
        ctx.invalidateQueries();
        // 后台结算可能让链/讨论/排队进入下一步或失败态，立即
        // 推进一次，不等下一轮前端同步。
        await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
        await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
        await flushQueuedSends(ctx).catch(backgroundError("排队发送发出", 0));
      };
      void runDispatchPhase().catch(async (error) => {
        console.error("[roundtable] 后台派发阶段失败", error);
        // 兜底结算：预认领行标失败不卡死；没有其他路线在跑时
        // 消息标 failed 让用户能重新发送，不无声挂 pending。
        for (const preclaimId of preclaimIds.values()) {
          await db
            .update(schema.hubDispatches)
            .set({ status: "failed", error: "后台派发阶段失败", updatedAt: new Date() })
            .where(and(eq(schema.hubDispatches.id, preclaimId), eq(schema.hubDispatches.status, "processing"), eq(schema.hubDispatches.hubMessageId, 0)))
            .catch(() => undefined);
        }
        if (directTargets.length === 0) {
          await db
            .update(schema.messages)
            .set({ hostStatus: "failed" })
            .where(and(eq(schema.messages.id, inserted.id), eq(schema.messages.hostStatus, "pending")))
            .catch(() => undefined);
        }
        ctx.invalidateQueries();
      });
      if (directTargets.length > 0) kickBackgroundDispatch(ctx);
      return {
        messageId: inserted.id,
        sessionId: session.id,
        targetMemberIds: targets.map((member) => member.id),
        hostStatus,
      };
}

// 派发执行与前端轮询解耦：发送/重试后立刻在后台踢一脚直连执行
// （不阻塞响应）；页面关掉时另有每分钟的定时同步兜底认领，
// 前端打开时 2 秒轮询照常。认领有状态锁，不会重复调用。
// 注意：后台执行跑在触发它的那个 action 的 ctx 里，所以凡是能
// 走到 performSend / flushQueuedSends 的 action（sendMessage、
// retryHostRequest、editMessage、regenerateReply、enqueueSend）
// 都必须声明 privileged.apiHttp（连同 hubHttp/secretCrypto/
// blobRead/hubUpload 全套），否则直连整段回退与智能体工具
// （web_search/fetch_url）一调特权通道就被拒——2026-12-19
// DeepSeek 联网失败就是 sendMessage 没声明 apiHttp，而模型
// 流式调用走 worker fetch 不受影响，看起来像「能聊不能联网」。
function kickBackgroundDispatch(ctx: Ctx): void {
  void runDirectDispatches(ctx).catch(backgroundError("直连派发执行", undefined));
}

// 本会话是否还在等这轮回复（排队发送的发出条件）：有未完成的
// 用户消息队列状态，或直连派发还在 pending/processing。
async function sessionWaiting(ctx: Ctx, sessionId: number): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const pendingMessages = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.sessionId, sessionId),
        inArray(schema.messages.hostStatus, ["pending", "processing"]),
        isNull(schema.messages.supersededAt),
      ),
    )
    .limit(1);
  if (pendingMessages.length > 0) return true;
  const pendingDirect = await db
    .select({ id: schema.directDispatches.id })
    .from(schema.directDispatches)
    .where(
      and(
        eq(schema.directDispatches.sessionId, sessionId),
        inArray(schema.directDispatches.status, ["pending", "processing"]),
      ),
    )
    .limit(1);
  if (pendingDirect.length > 0) return true;
  // Hub 派发在途也算等待：hostStatus 若提前结算，排队消息
  // 不能插队发出（上下文会缺这轮结论）。
  const pendingHub = await db
    .select({ id: schema.hubDispatches.id })
    .from(schema.hubDispatches)
    .where(
      and(
        eq(schema.hubDispatches.sessionId, sessionId),
        inArray(schema.hubDispatches.status, ["pending", "processing"]),
      ),
    )
    .limit(1);
  return pendingHub.length > 0;
}

// 服务端排队发出：每个会话回复齐了就按顺序发最旧的一条（一次
// 一条，保持轮次顺序；发出后这轮又进入等待，下一条等下轮）。
// 由 syncDirect/syncHub（前端轮询 + 每分钟定时任务）调用，关
// 页面也能在后台发完。失败如实落 failed，不静默丢。
async function flushQueuedSends(ctx: Ctx): Promise<number> {
  // 流水线下一步优先于排队消息发出，避免排队消息插进链中间。
  await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
  await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
  const db = ctx.db<typeof schema>();
  // sending 租约回收：认领者崩溃超 5 分钟的行回 pending 重发；
  // performSend 带 queued:<id> 幂等键，已实际发出的只返回
  // 已有消息，不重复派发。新鲜 sending 挡住同会话后续排队，
  // 不越序。
  await db
    .update(schema.queuedSends)
    .set({ status: "pending", leaseExpiresAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(schema.queuedSends.status, "sending"),
        or(lt(schema.queuedSends.updatedAt, new Date(Date.now() - 5 * 60_000)), and(isNotNull(schema.queuedSends.leaseExpiresAt), lt(schema.queuedSends.leaseExpiresAt, new Date()))),
      ),
    );
  const sendingRows = await db
    .select({ sessionId: schema.queuedSends.sessionId })
    .from(schema.queuedSends)
    .where(eq(schema.queuedSends.status, "sending"));
  const sendingSessions = new Set(sendingRows.map((row) => row.sessionId));
  // 公平调度：先取每会话最早一条 pending，再按 id 顺序处理，
  // A 会话排 20 条等待时 B 会话的可发消息不被全局 limit 挡住。
  const sessionHeads = await db
    .select({ sessionId: schema.queuedSends.sessionId })
    .from(schema.queuedSends)
    .where(eq(schema.queuedSends.status, "pending"))
    .groupBy(schema.queuedSends.sessionId)
    .limit(100);
  const pending: (typeof schema.queuedSends.$inferSelect)[] = [];
  for (const head of sessionHeads) {
    const [row] = await db.select().from(schema.queuedSends)
      .where(and(eq(schema.queuedSends.sessionId, head.sessionId), eq(schema.queuedSends.status, "pending")))
      .orderBy(asc(schema.queuedSends.id)).limit(1);
    if (row) pending.push(row);
  }
  pending.sort((a, b) => a.id - b.id);
  if (pending.length === 0) return 0;
  const seenSessions = new Set<number>();
  let sent = 0;
  for (const row of pending) {
    if (seenSessions.has(row.sessionId)) continue;
    if (sendingSessions.has(row.sessionId)) continue;
    seenSessions.add(row.sessionId);
    if (await sessionWaiting(ctx, row.sessionId)) continue;
    const [claimed] = await db
      .update(schema.queuedSends)
      .set({ status: "sending", leaseExpiresAt: new Date(Date.now() + 5 * 60_000), attempts: (row.attempts ?? 0) + 1, updatedAt: new Date() })
      .where(
        and(
          eq(schema.queuedSends.id, row.id),
          eq(schema.queuedSends.status, "pending"),
        ),
      )
      .returning();
    if (!claimed) continue;
    try {
      const result = await performSend(ctx, {
        sessionId: row.sessionId,
        content: row.content,
        targetMemberIds: parseTargetIds(row.targetMemberIds),
        attachmentIds: [],
        quoteMessageId: null,
        quoteExcerpt: "",
        quotes: parseQuotesJson(row.quotesJson),
        roundKind: "",
        chainMode: row.chainMode,
        clientRequestKey: `queued:${row.id}`,
        sourceQueuedSendId: row.id,
        skillId: row.skillId,
        skillAuto: row.skillAuto,
      });
      await db
        .update(schema.queuedSends)
        .set({
          status: "sent",
          sentMessageId: result.messageId,
          error: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.queuedSends.id, row.id),
            eq(schema.queuedSends.status, "sending"),
          ),
        );
      sent += 1;
    } catch (error) {
      await db
        .update(schema.queuedSends)
        .set({
          status: "failed",
          error:
            error instanceof Error ? error.message : "排队消息没能发出去",
          updatedAt: new Date(),
        })
        .where(eq(schema.queuedSends.id, row.id));
    }
  }
  if (sent > 0) ctx.invalidateQueries();
  return sent;
}


// ---- 链式流水线（用户编排、总管不插手） ---------------------------
// 按 @ 位置判定（Wang 的规则）：连续 @（@A @B 中间只有空格/顿号/
// 逗号等分隔、无实质指令）= 同一步并行同时派发；@ 之间隔着实质
// 指令（@A 做X，@B 做Y）= 按 @ 出现顺序接力，不再要求然后/按
// 提示词等先后依赖词（保留为辅助信号：段首/段尾先后词会被剥掉
// 不进指令）。混合式「@A @B 做X，@C 做Y」= 第一步 A、B 并行，
// 都完成后 C 接力；箭头语法保留（箭头即分组边界）。预览处可手动
// 切换接力/并行。按组顺序自动
// 执行，上一步回复全文与图片附件自动作为下一步输入（明确标注
// 「上一步（成员名）成果」），每步走与普通 @ 完全相同的发送
// 路径（直连/Hub/总管中转、上下文组装、工具开关都照常）。某步
// 失败停链并提示可从该步重试，不自动跳过；普通消息（无 → 或
// 不是每段都以 @成员 开头）行为完全不变。

const MAX_CHAIN_STEPS = 6;

type ChainRunRow = typeof schema.chainRuns.$inferSelect;
type ChainStepRow = typeof schema.chainSteps.$inferSelect;
type ParsedChainStep = {
member: MemberRow;
instruction: string;
modelOverride: string | null;
// 组号（1 起）：同组 = 连续 @ 的并行成员，组间按序接力。
// 落库时 stepIndex 即组号，同组多行共享一个 stepIndex。
groupIndex: number;
};

// 链段开头的 @ 别名：在现有 @ 规则（mentionAliases）之上补
// Muse 座位的口语叫法（@muse 二号 / @muse二号 / @二号 /
// @总管），与用户实际说法对齐。
function chainAliases(member: MemberRow): string[] {
const aliases = new Set(mentionAliases(member));
const short = member.name.replace(/^Muse\s+/, "");
if (short!== member.name) {
aliases.add(short.toLowerCase());
aliases.add(`muse ${short}`.toLowerCase());
aliases.add(`muse${short}`.toLowerCase());
}
const executorMatch = member.name.match(/执行(.+?)号/);
if (executorMatch?.[1]) {
aliases.add(`${executorMatch[1]}号`);
aliases.add(`muse ${executorMatch[1]}号`);
aliases.add(`muse${executorMatch[1]}号`);
}
return [...aliases];
}

// 接力判定模式：auto 按 @ 位置识别（连续 @ 并行、隔着指令接力），
// relay 用户在预览处手动改为接力（每个 @ 各成一步按序），parallel 手动
// 改为并行（多 @ 同时叫到，不走链）。纠正误判以用户选择为准。
type ChainMode = "auto" | "relay" | "parallel";

// 先后词清理（与前端 parseChainPreview 同规则，改一处改两处）：
// 判定只看 @ 位置，先后/依赖词不再必需；但段尾「…，然后 @B」与
// 段首「@GLM 最后汇总」的先后词是顺序标记不是指令，组装指令时
// 剥掉。依赖词（按提示词/评价这张图）留在指令里照常传给成员。
const CHAIN_HEAD_SEQUENCE =
  /^(然后|接着|紧接着|最后|之后|接下来|随后)[\s:：,，、]*/;

// 在 rest 开头匹配 @ 成员（最长别名优先）。
function matchChainMemberAt(
  rest: string,
  members: MemberRow[],
): { member: MemberRow; alias: string; modelOverride: string | null } | null {
  const lowered = rest.toLowerCase();
  let best: {
    member: MemberRow;
    alias: string;
    modelOverride: string | null;
  } | null = null;
  for (const member of members) {
    if (member.kind !== "ai" || member.hidden) continue;
    const options = parseModelOptions(member);
    for (const alias of chainAliases(member)) {
      if (!lowered.startsWith(alias)) continue;
      const next = rest.charAt(alias.length);
      // 别名后紧跟字母/数字/连字符说明 @ 的是更长的名字
      // （@Gemini2、@GLM-5.30），不算叫到这位；中文指令紧跟
      // 别名（@Gemini写…、@二号出图）照常认。
      if (next && /[a-zA-Z0-9_.-]/.test(next) && /[a-zA-Z0-9]$/.test(alias)) {
        continue;
      }
      if (!best || alias.length > best.alias.length) {
        const pinned = options.find(
          (option) =>
            option.label.toLowerCase() === alias ||
            option.modelName.toLowerCase() === alias,
        );
        best = {
          member,
          alias,
          modelOverride: pinned ? pinned.modelName : null,
        };
      }
    }
  }
  return best;
}

// 把引号内的文字抹成空格（长度不变）：引用/转述里提到的 @成员
// 与「然后」不触发接力识别，指令原文仍按原位置取。
function maskQuotedText(text: string): string { return maskProtectedText(text); }

// 连续 @ 判定：两个 @ 之间只有分隔符（空格/逗号/顿号/分号/冒号
// 等）或连接词（和/与/还有…）、没有实质指令文字 = 同一步并行；
// 隔着实质指令 = 分组边界，按 @ 顺序接力。
function isConsecutiveMentionGap(gap: string): boolean {
const rest = gap.replace(/[\s,，、;；:：·•|/\\\-—~]/g, "");
return rest === "" || ["和", "与", "及", "跟", "还有", "以及"].includes(rest);
}

// 一组（一步）的指令 = 组内最后一个 @ 之后、下一组第一个 @ 之前
// 的文字，剥掉段首先后词与段尾引入下一步的先后词/箭头。
function cleanChainInstruction(
raw: string,
opts: { stripHeadSequence: boolean; stripTail: boolean },
): string {
let instruction = raw.replace(/^[\s:：,，、]+/, "").trim();
if (opts.stripHeadSequence) {
instruction = instruction.replace(CHAIN_HEAD_SEQUENCE, "");
}
if (opts.stripTail) {
instruction = instruction
.replace(/\s*(?:→|->)\s*$/, "")
.replace(
/[，。；;！？、\s]*(然后|接着|紧接着|之后|做完后|做完之后|完成后|完成之后|最后|接下来|随后|其次|再让|再请|再叫|再由|再)(让|请|叫|由)?[\s:：,，、]*$/,
"",
)
.replace(/[，、；：\s]+$/, "")
.trim();
}
return instruction;
}

// 按 @ 位置解析接力：一条消息含多个 @成员，按出现顺序分组——
// 连续 @ 同组并行，隔着实质指令的 @ 开新组接力（箭头在指令段尾
// 自然形成边界）。force 时用户已手动改为接力，每个 @ 各成一步。
// 防误判：单 @、有 @ 对不上成员、开头长前言（像在讨论而非下
// 指令）、第一步没指令都不判；全部连续 @（只有一组）返回 null
// 走普通并行发送。
function parseChain(
content: string,
members: MemberRow[],
mode: ChainMode = "auto",
): ParsedChainStep[] | null {
if (mode === "parallel") return null;
const force = mode === "relay";
const trimmed = content.trim();
const masked = maskQuotedText(trimmed);
const mentions: {
member: MemberRow;
modelOverride: string | null;
index: number;
end: number;
}[] = [];
for (let i = 0; i < masked.length; i += 1) {
if (masked[i] !== "@") continue;
const best = matchChainMemberAt(masked.slice(i + 1), members);
// 有一个 @ 对不上任何成员（如邮箱、@所有人）：不猜，整条不判链。
if (!best) return null;
mentions.push({
member: best.member,
modelOverride: best.modelOverride,
index: i,
end: i + 1 + best.alias.length,
});
i = i + best.alias.length;
}
if (mentions.length < 2) return null;
const first = mentions[0];
if (!first) return null;
// 第一个 @ 之前的短前言（「先」「帮我」）并入第一步指令；
// 长前言或带句号更像讨论提到成员，不判接力。
const preamble = trimmed.slice(0, first.index).trim();
if (preamble.length > 16 || /[。！？!?]/.test(preamble)) return null;

const segments = mentions.map((mention, index) => {
const next = mentions[index + 1];
return trimmed.slice(mention.end, next ? next.index : trimmed.length);
});

// 分组：force 时每个 @ 一组；否则连续 @（间隔只有分隔/连接词）
// 同组，隔着实质指令开新组。
const groupOf: number[] = [];
let group = 1;
for (let index = 0; index < mentions.length; index += 1) {
if (index > 0) {
const gap = segments[index - 1] ?? "";
if (force || !isConsecutiveMentionGap(gap)) group += 1;
}
groupOf.push(group);
}
const groupCount = group;
if (groupCount < 2) return null;

const groupInstructions: string[] = [];
for (let g = 1; g <= groupCount; g += 1) {
const lastIndex = groupOf.lastIndexOf(g);
groupInstructions.push(
cleanChainInstruction(segments[lastIndex] ?? "", {
stripHeadSequence: g > 1,
stripTail: g < groupCount,
}),
);
}
if (preamble) {
// 第一步指令不能只靠前言凑数：「我昨天问了 @Gemini，@GLM
// 也这么说」是讨论不是接力，第一组没指令就不判。
if (!groupInstructions[0]) return null;
groupInstructions[0] = `${preamble} ${groupInstructions[0]}`;
} else if (!groupInstructions[0]) {
// 开头连续 @ 被手动改为接力（「@Gemini @GLM 你们怎么看」）：
// 第一组继承后面第一个非空指令（共同问题）。隔着先后词等
// 实质文字却没指令的（「@A 然后 @B 做X」）不继承、不判链。
if (!isConsecutiveMentionGap(segments[0] ?? "")) return null;
const shared = groupInstructions.slice(1).find((text) => text);
if (!shared) return null;
groupInstructions[0] = shared;
}

return mentions.map((mention, index) => ({
member: mention.member,
instruction: groupInstructions[(groupOf[index] ?? 1) - 1] ?? "",
modelOverride: mention.modelOverride,
groupIndex: groupOf[index] ?? 1,
}));
}

async function loadChain(
ctx: Ctx,
chainId: number,
): Promise<{ chain: ChainRunRow; steps: ChainStepRow[]} | null> {
const db = ctx.db<typeof schema>();
const [chain] = await db
.select()
.from(schema.chainRuns)
.where(eq(schema.chainRuns.id, chainId))
.limit(1);
if (!chain) return null;
const steps = await db
.select()
.from(schema.chainSteps)
.where(eq(schema.chainSteps.chainId, chainId))
.orderBy(asc(schema.chainSteps.stepIndex));
return { chain, steps};
}

// 把一条消息的附件克隆成待发送附件（共享字节），供下一步随
// 消息一起发给成员（上一步生成的图片给下一步看/作参考）。
async function cloneMessageAttachments(
ctx: Ctx,
sessionId: number,
sourceMessageId: number,
): Promise<number[]> {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.attachments)
.where(eq(schema.attachments.messageId, sourceMessageId))
.orderBy(asc(schema.attachments.id))
.limit(MAX_ATTACHMENTS_PER_MESSAGE);
const ids: number[] = [];
for (const row of rows) {
const [created] = await db
.insert(schema.attachments)
.values({
messageId: null,
sessionId,
blobKey: row.blobKey,
filename: row.filename,
mimeType: row.mimeType,
sizeBytes: row.sizeBytes,
kind: row.kind,
textContent: row.textContent,
origin: "reference",
})
.returning({ id: schema.attachments.id});
if (created) ids.push(created.id);
}
return ids;
}

// 按 id 克隆待发送附件（共享字节）：第一步并行组里每位成员各带
// 一份用户附件，不互相抢同一批待发送行。
async function cloneAttachmentIdsByIds(
ctx: Ctx,
sessionId: number,
ids: number[],
): Promise<number[]> {
if (ids.length === 0) return [];
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.attachments)
.where(inArray(schema.attachments.id, ids));
const byId = new Map(rows.map((row) => [row.id, row]));
const cloned: number[] = [];
for (const id of ids) {
const row = byId.get(id);
if (!row) continue;
const [created] = await db
.insert(schema.attachments)
.values({
messageId: null,
sessionId,
blobKey: row.blobKey,
filename: row.filename,
mimeType: row.mimeType,
sizeBytes: row.sizeBytes,
kind: row.kind,
textContent: row.textContent,
origin: "reference",
})
.returning({ id: schema.attachments.id});
if (created) cloned.push(created.id);
}
return cloned;
}

async function failChainStep(
ctx: Ctx,
chain: ChainRunRow,
step: ChainStepRow,
reason: string,
): Promise<void> {
const db = ctx.db<typeof schema>();
const [updated] = await db
.update(schema.chainSteps)
.set({ status: "failed", error: reason, updatedAt: new Date()})
.where(
and(
eq(schema.chainSteps.id, step.id),
inArray(schema.chainSteps.status, ["dispatching", "running"]),
),
)
.returning();
if (!updated) return;
await db
.update(schema.chainRuns)
.set({ status: "failed", updatedAt: new Date()})
.where(
and(
eq(schema.chainRuns.id, chain.id),
inArray(schema.chainRuns.status, ["running", "failed"]),
),
);
const members = await loadMembers(ctx);
const member = resolveMember(members, step.memberId);
await db.insert(schema.messages).values({
sessionId: chain.sessionId,
senderType: "system",
memberId: step.memberId,
senderName: "系统",
content: `流水线停在第 ${step.stepIndex}/${chain.totalSteps} 步（${member? vendorName(member): "成员"}）：${reason}。后面的步骤没有自动跳过，修好后点输入框上方「从第 ${step.stepIndex} 步重试」继续，或重新发一条。`,
targetMemberIds: "[]",
hostStatus: null,
replyToId: step.userMessageId,
});
ctx.invalidateQueries();
}

// 执行链的一步里的一位成员（同组多位并行时逐位派发，派发本身
// 异步、谁先回谁先显示）：组装这步的用户消息（带步骤标记；第 2
// 组起附上一组全部成员的成果全文与图片附件），走 performSend
// 正常派发。claim 用状态条件更新，两个推进同时跑也不会重复
// 执行同一行。
async function executeChainStep(
ctx: Ctx,
chainId: number,
stepRowId: number,
opts: {
fromStatus: "pending" | "failed";
attachmentIds?: number[];
quoteMessageId?: number | null;
quoteExcerpt?: string;
quotes?: QuoteRef[];
// 手动指定技能只随第一组传入；后续组按各自指令自动匹配。
skillId?: number | null;
skillAuto?: boolean;
},
): Promise<{
messageId: number;
sessionId: number;
targetMemberIds: number[];
hostStatus: z.infer<typeof hostStatusSchema> | null;
} | null> {
const db = ctx.db<typeof schema>();
const loaded = await loadChain(ctx, chainId);
if (!loaded) return null;
const { chain, steps } = loaded;
const step = steps.find((row) => row.id === stepRowId);
if (!step) return null;
const groupIndex = step.stepIndex;
const groupRows = steps.filter((row) => row.stepIndex === groupIndex);
// 原子认领：pending/failed -> dispatching，只有一个推进成功；
 // 其余并发推进拿到空结果直接返回，绝不重复派发。
const [claimed] = await db
.update(schema.chainSteps)
.set({
status: "dispatching",
error: null,
attempts: step.attempts + 1,
updatedAt: new Date(),
})
.where(
and(
eq(schema.chainSteps.id, step.id),
eq(schema.chainSteps.status, opts.fromStatus),
),
)
.returning();
if (!claimed) return null;
await db
.update(schema.chainRuns)
.set({ status: "running", currentStep: groupIndex, updatedAt: new Date() })
.where(
and(
eq(schema.chainRuns.id, chain.id),
inArray(schema.chainRuns.status, ["running", "failed"]),
),
);

const members = await loadMembers(ctx);
const member = resolveMember(members, step.memberId);
if (!member) {
await failChainStep(ctx, chain, claimed, "这位成员已不存在");
return null;
}
const mentionToken = step.modelOverride
? `@${step.modelOverride}`
: `@${member.name}`;
const instruction =
step.instruction ||
(groupIndex > 1 ? "按上一步的成果继续完成这一步" : "");
let content = `【流水线 ${groupIndex}/${chain.totalSteps}${
groupRows.length > 1 ? " · 本步并行" : ""
}】${mentionToken} ${instruction}`;
let attachmentIds = [...(opts.attachmentIds ?? [])];
if (groupIndex > 1) {
// 上一组全部成员的成果一起喂给这一步（并行组每位都算数），
// 图片附件同样全部带上（受单消息上限截断）。
const prevRows = steps.filter(
(row) => row.stepIndex === groupIndex - 1,
);
const prevParts: string[] = [];
for (const prev of prevRows) {
const prevMember = resolveMember(members, prev.memberId);
let prevContent = "";
// 上一步一轮多条（过程话+结论+附件）全部喂给下一步，不只
// 第一条；结论只要在本步执行前落地就不会被过程话顶掉。
const prevReplies = prev.userMessageId
? await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.replyToId, prev.userMessageId),
eq(schema.messages.senderType, "member"),
eq(schema.messages.memberId, prev.memberId),
isNull(schema.messages.supersededAt),
),
)
.orderBy(asc(schema.messages.id))
: [];
const replyRows =
prevReplies.length > 0
? prevReplies
: prev.replyMessageId
? await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, prev.replyMessageId))
.limit(1)
: [];
prevContent = replyRows
.map((reply) => reply.content.trim())
.filter(Boolean)
.join("\n\n");
for (const reply of replyRows) {
const cloned = await cloneMessageAttachments(
ctx,
chain.sessionId,
reply.id,
);
attachmentIds = [...attachmentIds, ...cloned].slice(
0,
MAX_ATTACHMENTS_PER_MESSAGE,
);
}
prevParts.push(
prevRows.length > 1
? `（${prevMember ? vendorName(prevMember) : "上一位成员"}）\n${
prevContent ||
"（没有文字回复，成果见随这条消息附带的图片/文件）"
}`
: prevContent,
);
}
const prevMember =
prevRows.length === 1 && prevRows[0]
? resolveMember(members, prevRows[0].memberId)
: undefined;
content += `\n\n【上一步${
prevRows.length > 1
? "成果"
: `（${prevMember ? vendorName(prevMember) : "上一位成员"}）成果`
}】\n${
prevParts.join("\n\n") ||
"（上一步没有文字回复，成果见随这条消息附带的图片/文件）"
}`;
if (attachmentIds.length > 0) {
content += "\n\n（上一步的图片/文件已作为附件随这条消息一起发给你）";
}
} else if (opts.fromStatus === "failed" && step.userMessageId) {
// 第一步重试：把上次尝试带的用户附件重新带上，不丢参考图。
const cloned = await cloneMessageAttachments(
ctx,
chain.sessionId,
step.userMessageId,
);
attachmentIds = [...attachmentIds, ...cloned].slice(
0,
MAX_ATTACHMENTS_PER_MESSAGE,
);
}

let result: Awaited<ReturnType<typeof performSend>>;
try {
result = await performSend(ctx, {
sessionId: chain.sessionId,
content,
targetMemberIds: [member.id],
attachmentIds,
quoteMessageId: opts.quoteMessageId ?? null,
quoteExcerpt: opts.quoteExcerpt ?? "",
quotes: opts.quotes,
roundKind: "chain",
chainStep: true,
chainStepId: step.id,
chainAttempt: claimed.attempts,
modelOverride: step.modelOverride || null,
// 技能自动匹配只看这一步指令，不看上一步成果全文。
skillId: opts.skillId ?? null,
skillAuto: opts.skillAuto,
skillMatchText: instruction,
});
} catch (error) {
await failChainStep(
ctx,
chain,
claimed,
error instanceof Error ? error.message : "这一步没能发出去",
);
throw error;
}
await db
.update(schema.chainSteps)
.set({
status: "running",
userMessageId: result.messageId,
updatedAt: new Date(),
})
.where(
and(
eq(schema.chainSteps.id, step.id),
eq(schema.chainSteps.status, "dispatching"),
),
);
// 立刻判定这一步有没有派发出去：停用/待接入/超窗拦发/Hub
// 直发失败时 performSend 不挂队列（hostStatus 为空或 failed
// 且没有在途派发），这一步当场失败停链，不假装在等。
const [sent] = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, result.messageId))
.limit(1);
if (sent && sent.hostStatus !== "pending" && sent.hostStatus !== "processing") {
const [note] = await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.replyToId, result.messageId),
eq(schema.messages.senderType, "system"),
),
)
.orderBy(desc(schema.messages.id))
.limit(1);
await failChainStep(
ctx,
chain,
{ ...claimed, userMessageId: result.messageId },
note?.content ?? "这一步没有派发出去",
);
}
ctx.invalidateQueries();
return result;
}

// 派发一整组（一步）：组内每位成员各发一条消息同时等待；一位
// 当场失败不拦同组其他成员派发，派完统一把链状态对齐（组内有
// 失败行 = 链 failed 等重试，全部在跑/完成 = running）。
async function executeChainGroup(
ctx: Ctx,
chainId: number,
groupIndex: number,
fromStatus: "pending" | "failed",
opts: {
attachmentIds?: number[];
quoteMessageId?: number | null;
quoteExcerpt?: string;
quotes?: QuoteRef[];
skillId?: number | null;
skillAuto?: boolean;
} = {},
): Promise<
{
messageId: number;
sessionId: number;
targetMemberIds: number[];
hostStatus: z.infer<typeof hostStatusSchema> | null;
}[]
> {
const loaded = await loadChain(ctx, chainId);
if (!loaded) return [];
const rows = loaded.steps.filter(
(row) => row.stepIndex === groupIndex && row.status === fromStatus,
);
const results: Awaited<ReturnType<typeof executeChainStep>>[] = [];
for (const [index, row] of rows.entries()) {
const attachmentIds =
index === 0
? opts.attachmentIds
: await cloneAttachmentIdsByIds(
ctx,
loaded.chain.sessionId,
opts.attachmentIds ?? [],
);
try {
const result = await executeChainStep(ctx, chainId, row.id, {
fromStatus,
attachmentIds,
quoteMessageId: opts.quoteMessageId,
quoteExcerpt: opts.quoteExcerpt,
quotes: opts.quotes,
skillId: opts.skillId,
skillAuto: opts.skillAuto,
});
if (result) results.push(result);
} catch {
// 这位已由 failChainStep 记失败停链；同组其他成员照常派发。
}
}
const after = await loadChain(ctx, chainId);
if (after && after.chain.status !== "done" && after.chain.status !== "cancelled") {
const groupRows = after.steps.filter(
(row) => row.stepIndex === groupIndex,
);
const db = ctx.db<typeof schema>();
await db
.update(schema.chainRuns)
.set({
status: groupRows.some((row) => row.status === "failed")
? "failed"
: "running",
currentStep: groupIndex,
updatedAt: new Date(),
})
.where(
and(
eq(schema.chainRuns.id, chainId),
inArray(schema.chainRuns.status, ["running", "failed"]),
),
);
}
return results.filter(
(
result,
): result is NonNullable<Awaited<ReturnType<typeof executeChainStep>>> =>
result !== null,
);
}

async function startChain(
ctx: Ctx,
args: SendArgs,
parsed: ParsedChainStep[],
): Promise<{
messageId: number;
sessionId: number;
targetMemberIds: number[];
hostStatus: z.infer<typeof hostStatusSchema> | null;
}> {
const totalSteps = Math.max(...parsed.map((step) => step.groupIndex));
if (totalSteps > MAX_CHAIN_STEPS) {
throw new Error(
`流水线最多 ${MAX_CHAIN_STEPS} 步，这条有 ${totalSteps} 步，请拆成两条发`,
);
}
const db = ctx.db<typeof schema>();
// 先校验再落链：附件/引用不合格时不留半成品 running 链，
// 之后 advanceChains 也不会在无原附件/引用情况下误执行。
await loadSession(ctx, args.sessionId);
if (args.attachmentIds.length > 0) {
const rows = await db
.select()
.from(schema.attachments)
.where(inArray(schema.attachments.id, args.attachmentIds));
if (
rows.length !== args.attachmentIds.length ||
rows.some((row) => row.messageId !== null || row.sessionId !== args.sessionId)
) {
throw new Error("有附件没找到或已经发过了，请移除后重新添加");
}
}
{
const quoteIds = [
...new Set(
(args.quotes && args.quotes.length > 0
? args.quotes.map((quote) => quote.messageId)
: args.quoteMessageId !== null
? [args.quoteMessageId]
: []
).slice(0, MAX_QUOTES),
),
];
if (quoteIds.length > 0) {
const quotedRows = await db
.select()
.from(schema.messages)
.where(inArray(schema.messages.id, quoteIds));
if (
quotedRows.length !== quoteIds.length ||
quotedRows.some((row) => row.sessionId !== args.sessionId)
) {
throw new Error("有被引用的消息不在这个会话里，请取消那条引用再发");
}
}
}
let chain: ChainRunRow | undefined;
try {
  [chain] = await db.insert(schema.chainRuns).values({
    sessionId: args.sessionId, status: "running", currentStep: 1, totalSteps,
    originalContent: args.content,
    sourceQueuedSendId: args.sourceQueuedSendId ?? null,
    sourceClientKey: args.clientRequestKey ? (args.clientRequestKey.startsWith("queued:") ? args.clientRequestKey : `client:${args.sessionId}:${args.clientRequestKey}`) : null,
    planId: args.planId ?? null, budgetTokens: args.budgetTokens ?? null,
  }).returning();
} catch (error) {
  const [existing] = await db.select().from(schema.chainRuns).where(
    args.sourceQueuedSendId ? eq(schema.chainRuns.sourceQueuedSendId, args.sourceQueuedSendId)
      : and(eq(schema.chainRuns.sessionId, args.sessionId), eq(schema.chainRuns.sourceClientKey, args.clientRequestKey ? `client:${args.sessionId}:${args.clientRequestKey}` : "")),
  ).limit(1);
  if (!existing) throw error;
  chain = existing;
  const existingSteps = await db.select().from(schema.chainSteps).where(eq(schema.chainSteps.chainId, chain.id));
  if (existingSteps.length > 0) {
    await advanceChains(ctx).catch(backgroundError("接力恢复推进", 0));
    const [first] = existingSteps.sort((a,b)=>a.id-b.id);
    if (first?.userMessageId) return { messageId: first.userMessageId, sessionId: args.sessionId, targetMemberIds: [first.memberId], hostStatus: "pending" };
    throw new Error("这条接力已在恢复中，请稍后刷新，不要重复发送。");
  }
}
if (!chain) throw new Error("流水线没能创建，请再试一次");
{
  const statements: BatchItem<"sqlite">[] = parsed.map((step) => db.insert(schema.chainSteps).values({
    chainId: chain.id, stepIndex: step.groupIndex, memberId: step.member.id,
    instruction: step.instruction, modelOverride: step.modelOverride ?? "", status: "pending",
  }));
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}
let results: Awaited<ReturnType<typeof executeChainGroup>>;
try {
results = await executeChainGroup(ctx, chain.id, 1, "pending", {
attachmentIds: args.attachmentIds,
quoteMessageId: args.quoteMessageId,
quoteExcerpt: args.quoteExcerpt,
quotes: args.quotes,
skillId: args.skillId ?? null,
skillAuto: args.skillAuto,
});
} catch (error) {
// 首步派发抛错：整链标 cancelled，不留 running 半成品堵队列。
await db
.update(schema.chainRuns)
.set({ status: "cancelled", updatedAt: new Date() })
.where(eq(schema.chainRuns.id, chain.id));
await db
.update(schema.chainSteps)
.set({ status: "cancelled", updatedAt: new Date() })
.where(eq(schema.chainSteps.chainId, chain.id));
throw error;
}
const first = results[0];
if (!first) throw new Error("流水线第一步没能发出去，请再试一次");
return {
...first,
targetMemberIds: results.flatMap((result) => result.targetMemberIds),
hostStatus: results.some(
(result) =>
result.hostStatus === "pending" ||
result.hostStatus === "processing",
)
? "pending"
: first.hostStatus,
};
}

// 推进所有在跑的链：当前组全部成员回复落地才自动发下一组；组
// 内一位失败（直连/Hub 派发失败、队列 failed、队列已结束却没
// 收到该成员回复）就停链提示重试，同组其他成员照常等回复、
// 落地记完成。已失败的链若失败行后来收到回复（用户点了「改走
// 总管中转重试」等），自动续跑，不重复调用。
// 调用点：postSeatReply（直连/Hub/中转回复落地）、syncDirect、
// syncHub、markHandled、排队发出前——关页面时靠每分钟定时同步。
// 过程话暂缓结算（2026-12-19 实证：一轮先发「正在打开…」
// 过程话、结论随后才到）。链/讨论见第一条回复就推进，会把
// 过程话喂给下一步、主持判定按过程话解析，结论被关在外面。
// Hub 跟随还没关门、最后回复在 150 秒内、且最新回复像过程
// 话（短、含进行时措辞、无结论标记、无附件）时暂缓结算，
// 等结论落地或静默超时再结算；表态已出现立即结算。
async function hubTurnLooksUnfinished(
  ctx: Ctx,
  userMessageId: number,
  memberId: number,
  latestReply: MessageRow,
): Promise<boolean> {
  const content = latestReply.content.trim();
  if (content.length > 200) return false;
  if (/【表态】|结论|完成|如下|##/.test(content)) return false;
  if (
    !/(正在|稍等|我先|打开|查一下|看一下|处理中|马上|等一下|让我|先去|去查|去看|生成中|画一下|试一下)/.test(
      content,
    )
  ) {
    return false;
  }
  const db = ctx.db<typeof schema>();
  const [attachment] = await db
    .select({ id: schema.attachments.id })
    .from(schema.attachments)
    .where(eq(schema.attachments.messageId, latestReply.id))
    .limit(1);
  if (attachment) return false;
  const [dispatch] = await db
    .select()
    .from(schema.hubDispatches)
    .where(
      and(
        eq(schema.hubDispatches.userMessageId, userMessageId),
        eq(schema.hubDispatches.memberId, memberId),
      ),
    )
    .orderBy(desc(schema.hubDispatches.id))
    .limit(1);
  if (!dispatch || dispatch.status !== "done") return false;
  if (dispatch.followUpClosedAt !== null) return false;
  const lastAt = dispatch.lastReplyAt?.getTime() ?? latestReply.createdAt.getTime();
  return Date.now() - lastAt < 150_000;
}

async function advanceChains(ctx: Ctx): Promise<number> {
const db = ctx.db<typeof schema>();
const chains = await db
.select()
.from(schema.chainRuns)
.where(inArray(schema.chainRuns.status, ["running", "failed"]))
.orderBy(asc(schema.chainRuns.id))
.limit(25);
let advanced = 0;
for (const chainRow of chains) {
try {
// 孤儿链（会话已删）：标 cancelled，不占推进名额堵新链。
const [chainSession] = await db
.select({ id: schema.sessions.id })
.from(schema.sessions)
.where(eq(schema.sessions.id, chainRow.sessionId))
.limit(1);
if (!chainSession) {
await db
.update(schema.chainRuns)
.set({ status: "cancelled", updatedAt: new Date() })
.where(eq(schema.chainRuns.id, chainRow.id));
await db
.update(schema.chainSteps)
.set({ status: "cancelled", updatedAt: new Date() })
.where(eq(schema.chainSteps.chainId, chainRow.id));
continue;
}
// 一次推进里把能连走的都走完（并行组多位同时落地、失败后
// 回复补上等），上限防死循环。
for (let iteration = 0; iteration < 10; iteration += 1) {
const loaded = await loadChain(ctx, chainRow.id);
if (!loaded) break;
const { chain, steps } = loaded;
if (chain.status !== "running" && chain.status !== "failed") break;
const groupRows = steps.filter(
(row) => row.stepIndex === chain.currentStep,
);
if (groupRows.length === 0) break;

// 组内还没派发的行（刚建链/推进中断）先派发。
if (groupRows.some((row) => row.status === "pending")) {
await executeChainGroup(ctx, chain.id, chain.currentStep, "pending");
advanced += 1;
continue;
}

// 回复落地记完成（失败行后来收到回复也算，自动续跑）。一轮
// 多条时成果指针认最新一条（结论），不认过程话。
let markedDone = false;
for (const row of groupRows) {
if (row.status !== "running" && row.status !== "failed") continue;
if (!row.userMessageId) continue;
const [reply] = await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.replyToId, row.userMessageId),
eq(schema.messages.senderType, "member"),
eq(schema.messages.memberId, row.memberId),
isNull(schema.messages.supersededAt),
),
)
.orderBy(desc(schema.messages.id))
.limit(1);
if (!reply) continue;
// 过程话先到、结论可能还在路上：暂缓记完成，不把过程话
// 喂给下一步（跟随关门/静默超时后照常结算）。
if (await hubTurnLooksUnfinished(ctx, row.userMessageId, row.memberId, reply)) continue;
const [doneRow] = await db
.update(schema.chainSteps)
.set({
status: "done",
replyMessageId: reply.id,
error: null,
updatedAt: new Date(),
})
.where(
and(
eq(schema.chainSteps.id, row.id),
inArray(schema.chainSteps.status, ["running", "failed"]),
),
)
.returning({ id: schema.chainSteps.id });
if (doneRow) markedDone = true;
}
if (markedDone) {
advanced += 1;
continue;
}

// 整组完成：最后一组收尾，否则派发下一组。
if (groupRows.every((row) => row.status === "done")) {
if (chain.currentStep >= chain.totalSteps) {
// 完成只认领一次：并发推进只有一个能把链置 done 并发完成
// 提示，其余直接结束，不重复提示。
const [finished] = await db
.update(schema.chainRuns)
.set({ status: "done", updatedAt: new Date() })
.where(
and(
eq(schema.chainRuns.id, chain.id),
eq(schema.chainRuns.currentStep, chain.currentStep),
inArray(schema.chainRuns.status, ["running", "failed"]),
),
)
.returning({ id: schema.chainRuns.id });
if (!finished) break;
await db
.insert(schema.messages)
.values({
sessionId: chain.sessionId,
senderType: "system",
memberId: null,
senderName: "系统",
content: `流水线完成（共 ${chain.totalSteps} 步）。`,
targetMemberIds: "[]",
hostStatus: null,
replyToId: groupRows[groupRows.length - 1]?.userMessageId ?? null,
sourceKey: `chain-complete:${chain.id}`,
})
.onConflictDoNothing();
ctx.invalidateQueries();
} else {
const nextGroup = chain.currentStep + 1;
// 推进到下一组只认领一次（currentStep 条件更新）：输家直接
// 结束，赢家派发下一组（组内每行再各自原子认领）。
const [advancedTo] = await db
.update(schema.chainRuns)
.set({
status: "running",
currentStep: nextGroup,
updatedAt: new Date(),
})
.where(
and(
eq(schema.chainRuns.id, chain.id),
eq(schema.chainRuns.currentStep, chain.currentStep),
inArray(schema.chainRuns.status, ["running", "failed"]),
),
)
.returning({ id: schema.chainRuns.id });
if (!advancedTo) break;
await executeChainGroup(ctx, chain.id, nextGroup, "pending");
}
advanced += 1;
continue;
}

// 还没回复：逐位查派发/队列状态判定失败。
let changed = false;
for (const row of groupRows) {
// dispatching = 某个推进正在派发这一步（用户消息可能还没
// 落库）：绝不重置重派——2026-12-19 重复派发 7 次正是这里
// 把认领后无消息的窗口误判中断。只有认领超过 10 分钟仍无
// 消息（认领者真中断）才条件重置回 pending。
if (row.status === "dispatching") {
if (
!row.userMessageId &&
Date.now() - row.updatedAt.getTime() > 10 * 60_000
) {
const [reset] = await db
.update(schema.chainSteps)
.set({ status: "pending", updatedAt: new Date() })
.where(
and(
eq(schema.chainSteps.id, row.id),
eq(schema.chainSteps.status, "dispatching"),
eq(schema.chainSteps.updatedAt, row.updatedAt),
isNull(schema.chainSteps.userMessageId),
),
)
.returning({ id: schema.chainSteps.id });
if (reset) changed = true;
}
continue;
}
if (row.status !== "running") continue;
if (!row.userMessageId) {
// 旧版认领（running 无消息）：同样只在超过 10 分钟后条件
// 重置，窗口内一律等派发者落消息。
if (Date.now() - row.updatedAt.getTime() > 10 * 60_000) {
const [reset] = await db
.update(schema.chainSteps)
.set({ status: "pending", updatedAt: new Date() })
.where(
and(
eq(schema.chainSteps.id, row.id),
eq(schema.chainSteps.status, "running"),
eq(schema.chainSteps.updatedAt, row.updatedAt),
isNull(schema.chainSteps.userMessageId),
),
)
.returning({ id: schema.chainSteps.id });
if (reset) changed = true;
}
continue;
}
const [userMessage] = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, row.userMessageId))
.limit(1);
const [directRow] = await db
.select()
.from(schema.directDispatches)
.where(
and(
eq(schema.directDispatches.userMessageId, row.userMessageId),
eq(schema.directDispatches.memberId, row.memberId),
),
)
.orderBy(desc(schema.directDispatches.id))
.limit(1);
const [hubRow] = await db
.select()
.from(schema.hubDispatches)
.where(
and(
eq(schema.hubDispatches.userMessageId, row.userMessageId),
eq(schema.hubDispatches.memberId, row.memberId),
),
)
.orderBy(desc(schema.hubDispatches.id))
.limit(1);
let failure: string | null = null;
if (directRow?.status === "failed") {
failure = `直连调用失败：${directRow.error ?? "未知原因"}`;
} else if (directRow?.status === "cancelled") {
failure = "这一步的等待已被停止";
} else if (hubRow?.status === "failed") {
failure = hubRow.error ?? "Hub 派发失败";
} else if (userMessage?.hostStatus === "failed") {
failure = "这一步没能派发成功";
} else if (userMessage?.hostStatus === "replied") {
// 队列已结束却没有这位成员的回复（总管说明了失败等）。
failure = "队列已结束，但没有收到这位成员的回复";
} else if (!userMessage) {
failure = "这一步的消息已不存在";
}
if (failure) {
await failChainStep(ctx, chain, row, failure);
changed = true;
}
}
if (changed) {
advanced += 1;
continue;
}
// 组内有失败且没人在跑：链状态对齐为 failed 等重试。
if (
groupRows.some((row) => row.status === "failed") &&
chain.status !== "failed"
) {
await db
.update(schema.chainRuns)
.set({ status: "failed", updatedAt: new Date() })
.where(
and(
eq(schema.chainRuns.id, chain.id),
eq(schema.chainRuns.status, "running"),
),
);
}
break;
}
} catch {
// 单条链推进失败不阻断其他链与调用方；下一次同步会重试。
}
}
return advanced;
}


// ---- 自主讨论（主持人制，真正的智能而非轮流复读） -----------------
// Wang 选成员/话题/轮数后总管主持：开场界定问题、拆子问题、按
// 特长分配视角角色、给出聚焦问题；第一轮并行独立发言，第二轮
// 起轮流针对聚焦问题与彼此发言反驳补充（点名回应、可认输修正）；
// 每轮后主持人短评共识/分歧并判定继续/提前收尾/建议加轮（加轮
// 必须 Wang 确认）；终局结构化总结只引用发言原文标出处，成员再
// 逐个表态。预算/时长触顶自动转总结。Wang 可插话转向、提前
// 结束、延长一轮、直接停止。所有回合走 performSend 现有路径
// （直连/Hub/中转），内部指令消息不显示、不进上下文组装，成员
// 看到的是话题、主持人开场/短评与彼此发言原文。

type DiscussionRunRow = typeof schema.discussionRuns.$inferSelect;
type DiscussionTurnRow = typeof schema.discussionTurns.$inferSelect;

// 表态只是 ≤60 字的一句话，正常几十秒内回来。已派发（running）
// 超过 3 分钟还没回复的成员按未表态处理：取消其底层派发、以
// 已有票数计票收尾并点名，不让一位无响应成员把整场讨论卡在
// vote 阶段（2026-12-19 实证：执行三号表态已直发 Hub 却 5 分钟
// 无回复，4/5 票到齐仍不结束）。pending 回合还没派发，不计
// 超时——推进到它时先派发，派发后才开始计时。
const DISCUSSION_VOTE_TIMEOUT_MS = 3 * 60_000;

const DISCUSSION_ROLE_DEFS: { role: string; keywords: string[]}[] = [
{ role: "证据派", keywords: ["查资料", "搜索", "研究", "证据", "资讯"]},
{ role: "怀疑派", keywords: ["风险", "审查", "安全", "挑错", "评审"]},
{ role: "实操派", keywords: ["执行", "落地", "工程", "实操", "动手"]},
{ role: "逻辑派", keywords: ["推理", "代码", "逻辑", "数学", "分析"]},
{ role: "乐观派", keywords: ["创意", "发散", "想象", "机会"]},
{ role: "成本派", keywords: ["成本", "财务", "算账", "价格"]},
{ role: "用户派", keywords: ["中文", "表达", "沟通", "用户", "体验"]},
];
const DISCUSSION_ROLE_FALLBACK = [
"乐观派",
"怀疑派",
"实操派",
"证据派",
"逻辑派",
"成本派",
"用户派",
];
const DISCUSSION_ROLE_LENS: Record<string, string> = {
乐观派: "找机会与上限：这件事最好的情况能到什么程度，靠什么成立",
怀疑派: "挑风险与反例：哪里最可能翻车，什么证据会推翻乐观判断",
实操派: "落地路径：真要做，第一步做什么、要多少时间与资源、卡点在哪",
证据派: "查证事实：关键主张有没有可靠来源，数字与日期对不对得上",
逻辑派: "推理结构：前提是否成立、因果链有没有跳步、有没有偷换概念",
成本派: "算账与取舍：投入产出、机会成本、和替代方案比划不划算",
用户派: "站在 Wang 的角度：他的时间、资金与处境下，这个结论意味着什么",
};

function assignDiscussionRoles(
participants: MemberRow[],
): Record<string, string> {
const used = new Set<string>();
const roles: Record<string, string> = {};
for (const member of participants) {
const haystack = `${member.name} ${member.role}`;
const matched = DISCUSSION_ROLE_DEFS.find(
(def) =>
!used.has(def.role) &&
def.keywords.some((keyword) => haystack.includes(keyword)),
);
const role =
matched?.role??
DISCUSSION_ROLE_FALLBACK.find((entry) =>!used.has(entry))??
"实操派";
used.add(role);
roles[String(member.id)] = role;
}
return roles;
}

// 开始前预估（与前端同公式）：发言输入随轮次累积彼此发言，
// 主持人开场/短评/总结与表态都计入；联网工具轮次会更高，
// 界面如实标注为估算区间，真实用量以回复 usage 为准。
function estimateDiscussionTokens(
memberCount: number,
rounds: number,
baseContextTokens: number,
): number {
let total = baseContextTokens + 1500; // 主持人开场
for (let round = 1; round <= rounds; round += 1) {
const speechInput =
baseContextTokens + (round - 1) * memberCount * 550 + 900;
total += memberCount * (speechInput + 700);
total += baseContextTokens + round * memberCount * 550 + 1200; // 短评
}
total += baseContextTokens + rounds * memberCount * 550 + 2500; // 总结
total += memberCount * (baseContextTokens + rounds * memberCount * 550 + 300);
return Math.round(total);
}

function parseDiscussionRoles(raw: string): Record<string, string> {
try {
const parsed = JSON.parse(raw) as unknown;
if (parsed && typeof parsed === "object" &&!Array.isArray(parsed)) {
return parsed as Record<string, string>;
}
} catch {
// 损坏的角色 JSON 按空处理，发言指令退回通用视角。
}
return {};
}

function parseSteerNotes(raw: string): string[] {
try {
const parsed = JSON.parse(raw) as unknown;
if (Array.isArray(parsed)) {
return parsed.filter(
(entry): entry is string => typeof entry === "string",
);
}
} catch {
// 同上。
}
return [];
}

async function loadDiscussion(
ctx: Ctx,
discussionId: number,
): Promise<{
run: DiscussionRunRow;
turns: DiscussionTurnRow[];
} | null> {
const db = ctx.db<typeof schema>();
const [run] = await db
.select()
.from(schema.discussionRuns)
.where(eq(schema.discussionRuns.id, discussionId))
.limit(1);
if (!run) return null;
const turns = await db
.select()
.from(schema.discussionTurns)
.where(eq(schema.discussionTurns.discussionId, discussionId))
.orderBy(asc(schema.discussionTurns.id));
return { run, turns};
}

function discussionParticipants(
run: DiscussionRunRow,
members: MemberRow[],
): MemberRow[] {
return parseTargetIds(run.memberIds)
.map((id) => resolveMember(members, id))
.filter((member): member is MemberRow => Boolean(member));
}

function discussionSteerBlock(run: DiscussionRunRow): string {
const notes = parseSteerNotes(run.steerNotes);
if (notes.length === 0) return "";
return `\nWang 中途插话（最高优先级，发言必须回应）：\n${notes.map((note) => `- ${note}`).join("\n")}`;
}

function discussionTurnContent(args: {
run: DiscussionRunRow;
turn: DiscussionTurnRow;
members: MemberRow[];
toolsEnabled: boolean;
}): string {
const { run, turn, members} = args;
const participants = discussionParticipants(run, members);
const roles = parseDiscussionRoles(run.roles);
const roster = participants
.map(
(member) =>
`${vendorName(member)}（${roles[String(member.id)]?? "实操派"}）`,
)
.join("、");
const evidenceRule = args.toolsEnabled
? "证据纪律：联网已开，关键事实主张请用工具查证并附来源链接；查不到的明确标「猜测/待查证」，不要把猜测说成事实。"
: "证据纪律：联网未开，关键事实主张若无把握必须明确标「猜测/待查证」，不要编造数字、日期与来源。";
const steer = discussionSteerBlock(run);
if (turn.kind === "opening") {
return `\u3010讨论·主持开场\u3011你是这场自主讨论的主持人（总管），不下场发表自己的观点，只主持。
话题：${run.topic}
参与成员与视角角色（已按特长分配）：${roster}
共 ${run.totalRounds} 轮：第一轮并行独立发言，之后轮流交锋，每人每轮 300–500 字；每轮后你短评并判定继续/提前收尾/建议加轮；最后你结构化总结、成员表态。
请写开场（400 字内）：1）界定问题——这场讨论到底要回答什么、什么不讨论；2）拆成 2–3 个子问题；3）宣布角色分工与规则（针对聚焦问题发言、点名回应彼此、可认输修正、禁止复读套话）；4）给出第一轮聚焦问题。
最后一行单独写：\u3010聚焦问题\u3011<第一轮所有人都要回答的那一个问题>${steer}`;
}
if (turn.kind === "speech") {
const me = participants.find((member) => member.id === turn.memberId);
const role = turn.role || "实操派";
const roundRule =
turn.round === 1
? "这是第一轮独立发言：不要参考或猜测其他成员会说什么，给出你自己的立场、最强论据，以及你最大的不确定点。"
: `这是第 ${turn.round} 轮交锋：上下文里有主持人短评与前面所有发言。你必须点名回应至少一位成员的具体观点（赞成并补强、反驳并给理由、或认输修正自己的立场），不要重复自己上一轮的话，没有新东西就明确说「我维持立场，补充一点：…」。`;
return `\u3010讨论·第${turn.round}轮\u3011自主讨论进行中。话题：${run.topic}
你是 ${me? vendorName(me): "成员"}，本场视角角色：${role}（${DISCUSSION_ROLE_LENS[role]?? "从你的专长出发"}）。其他成员：${roster}。主持人是总管。
本轮聚焦问题：${run.focusQuestion || run.topic}
${roundRule}
要求：300–500 字，先给结论再给理由；只谈聚焦问题，不跑题、不寒暄、不 @ 任何人。${evidenceRule}
最后一行单独写：\u3010一句话立场\u3011<你现在的结论>${steer}`;
}
if (turn.kind === "interlude") {
const isFinalRound = turn.round >= run.totalRounds;
return `\u3010讨论·主持短评·第${turn.round}轮后\u3011你是主持人（总管），不发表自己的新观点，只做短评与判定。话题：${run.topic}。参与成员：${roster}。已完成第 ${turn.round}/${run.totalRounds} 轮，发言原文都在上下文里。
请写短评（300 字内）：1）共识——谁和谁已经一致（点名）；2）分歧——核心争点是什么、各方理由（点名引用）；3）有没有人在重复自己或别人、回避聚焦问题。
然后判定：观点已趋同或开始重复就「提前收尾」省成本；${isFinalRound? "这是最后一轮——分歧仍大且再聊一轮真能推进就「建议加轮」（等 Wang 确认，不自动加），否则「继续」进入总结": "分歧仍有价值就「继续」；分歧大到预定轮数不够、值得多聊一轮就「建议加轮」"}。
最后两行单独写：
\u3010判定\u3011继续|提前收尾|建议加轮（三选一，只写选中的）
\u3010聚焦问题\u3011<下一轮所有人都要回答的那一个问题，要针对当前最大分歧>${steer}`;
}
if (turn.kind === "summary") {
return `\u3010讨论·总结\u3011你是主持人（总管），现在做终局总结。话题：${run.topic}。参与成员：${roster}。${run.endReason? `讨论提前进入总结，原因：${run.endReason}。`: ""}全部发言原文都在上下文里。
铁律：只引用成员发言原文并标明出处（谁说的），不加入你自己的新观点、不编造没人说过的话；你的判断只能体现在归纳结构上。
按这个结构写：
## 结论
（一句话回答话题，注明这是共识还是多数意见）
## 共识
（逐条，标出处）
## 分歧
（逐条：争点 + 各方理由 + 出处）
## 猜测与待查证
（没有证据支撑的主张逐条列出，标谁提出的、需要查什么）
## 行动清单
（可执行的下一步，注明依据哪条共识/分歧）
## 风险
（照结论做最可能翻车的地方，标出处）
写完后成员会对结论逐个表态，你不用替他们表态。${steer}`;
}
return `\u3010讨论·表态\u3011自主讨论的总结已出（在上下文里）。话题：${run.topic}。你是 ${participants.find((member) => member.id === turn.memberId)? vendorName(participants.find((member) => member.id === turn.memberId) as MemberRow): "成员"}，视角角色：${turn.role || "实操派"}。
请对总结的「结论」表态：第一行单独写\u3010表态\u3011赞成|保留|反对（三选一，只写选中的），然后用不超过 60 字说明理由（与你讨论中的立场一致即可，改主意了就说为什么）。不要展开新论证。`;
}

async function dispatchDiscussionTurn(
ctx: Ctx,
run: DiscussionRunRow,
turn: DiscussionTurnRow,
): Promise<boolean> {
const db = ctx.db<typeof schema>();
const [claimed] = await db
.update(schema.discussionTurns)
.set({
status: "dispatching",
error: null,
attempts: turn.attempts + 1,
updatedAt: new Date(),
})
.where(
and(
eq(schema.discussionTurns.id, turn.id),
eq(schema.discussionTurns.status, "pending"),
),
)
.returning();
if (!claimed) return false;
const members = await loadMembers(ctx);
const session = await loadSession(ctx, run.sessionId);
const content = discussionTurnContent({
run,
turn: claimed,
members,
toolsEnabled: session.toolsEnabled,
});
const reserveEstimate = estimateTokens(content) + 8000 + (turn.kind === "summary" ? 0 : 12000);
if (run.tokensUsed + (run.reservedTokens ?? 0) + reserveEstimate > run.tokenBudget) {
  await db.update(schema.discussionTurns).set({ status: "pending", error: `预算不足：已用约 ${run.tokensUsed}、已预留约 ${run.reservedTokens ?? 0}、本回合需预留约 ${reserveEstimate}，上限 ${run.tokenBudget}。追加预算后继续。`, updatedAt: new Date() }).where(eq(schema.discussionTurns.id, turn.id));
  await db.update(schema.discussionRuns).set({ budgetStatus: "paused", updatedAt: new Date() }).where(eq(schema.discussionRuns.id, run.id));
  await discussionSystemNote(ctx, run, `讨论已因成本预算暂停：已用约 ${Math.round(run.tokensUsed / 1000)}k、已预留约 ${Math.round((run.reservedTokens ?? 0) / 1000)}k、本回合需预留约 ${Math.round(reserveEstimate / 1000)}k，上限 ${Math.round(run.tokenBudget / 1000)}k。在讨论条追加预算后继续；已发出的外部操作与费用不会回滚。`);
  ctx.invalidateQueries();
  return false;
}
await db.update(schema.discussionRuns).set({ reservedTokens: sql`${schema.discussionRuns.reservedTokens} + ${reserveEstimate}`, budgetStatus: "ok", updatedAt: new Date() }).where(eq(schema.discussionRuns.id, run.id));
try {
const result = await performSend(ctx, {
sessionId: run.sessionId,
content,
targetMemberIds: [turn.memberId],
attachmentIds: [],
quoteMessageId: null,
quoteExcerpt: "",
roundKind: "discussion",
chainStep: true,
clientRequestKey: `discussion-turn:${turn.id}:attempt:${claimed.attempts}`,
skillAuto: false,
contextScopeOverride: "full",
});
await db
.update(schema.discussionTurns)
.set({
status: "running",
userMessageId: result.messageId,
updatedAt: new Date(),
})
.where(
and(
eq(schema.discussionTurns.id, turn.id),
eq(schema.discussionTurns.status, "dispatching"),
),
);
// 没真正派出去（停用/待接入/超窗拦发/Hub 失败）：当场记失败，
// 推进逻辑决定跳过这位成员还是停下等重试，不假装在等。
const [sent] = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, result.messageId))
.limit(1);
if (
sent &&
sent.hostStatus!== "pending" &&
sent.hostStatus!== "processing"
) {
const [note] = await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.replyToId, result.messageId),
eq(schema.messages.senderType, "system"),
),
)
.orderBy(desc(schema.messages.id))
.limit(1);
await db
.update(schema.discussionTurns)
.set({
status: "failed",
error: note?.content?? "这一回合没有派发出去",
updatedAt: new Date(),
})
.where(eq(schema.discussionTurns.id, turn.id));
}
ctx.invalidateQueries();
return true;
} catch (error) {
await db
.update(schema.discussionTurns)
.set({
status: "failed",
error: error instanceof Error? error.message: "这一回合没能发出去",
updatedAt: new Date(),
})
.where(eq(schema.discussionTurns.id, turn.id));
ctx.invalidateQueries();
return true;
}
}

async function createDiscussionTurns(
ctx: Ctx,
run: DiscussionRunRow,
kind: DiscussionTurnRow["kind"],
round: number,
memberIds: number[],
): Promise<void> {
const db = ctx.db<typeof schema>();
const roles = parseDiscussionRoles(run.roles);
for (const memberId of memberIds) {
await db.insert(schema.discussionTurns).values({
discussionId: run.id,
kind,
round,
memberId,
role: roles[String(memberId)]?? "",
status: "pending",
});
}
}

async function discussionSystemNote(
ctx: Ctx,
run: DiscussionRunRow,
content: string,
): Promise<void> {
const db = ctx.db<typeof schema>();
await db.insert(schema.messages).values({
sessionId: run.sessionId,
senderType: "system",
memberId: null,
senderName: "系统",
content,
targetMemberIds: "[]",
hostStatus: null,
replyToId: null,
});
ctx.invalidateQueries();
}

// 推进所有在跑的讨论：回合回复落地记完成（含用量与聚焦/判定/
// 表态解析），失败按回合类型决定跳过成员还是停下等重试；阶段
// 全部终态后转下一阶段。调用点与 advanceChains 相同（回复落地、
// syncDirect/syncHub、markHandled、排队发出前、控制动作）。
async function advanceDiscussions(ctx: Ctx): Promise<number> {
const db = ctx.db<typeof schema>();
const runs = await db
.select()
.from(schema.discussionRuns)
.where(eq(schema.discussionRuns.status, "running"))
.orderBy(asc(schema.discussionRuns.id))
.limit(10);
let advanced = 0;
for (const runRow of runs) {
try {
const [sessionRow] = await db
.select({ id: schema.sessions.id})
.from(schema.sessions)
.where(eq(schema.sessions.id, runRow.sessionId))
.limit(1);
if (!sessionRow) {
await db
.update(schema.discussionRuns)
.set({ status: "cancelled", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, runRow.id));
await db
.update(schema.discussionTurns)
.set({ status: "cancelled", updatedAt: new Date()})
.where(eq(schema.discussionTurns.discussionId, runRow.id));
continue;
}
for (let iteration = 0; iteration < 12; iteration += 1) {
const loaded = await loadDiscussion(ctx, runRow.id);
if (!loaded) break;
const { run, turns} = loaded;
if (run.status!== "running") break;
const phaseTurns = turns.filter((turn) =>
run.phase === "opening"
? turn.kind === "opening"
: run.phase === "round"
? turn.kind === "speech" && turn.round === run.currentRound
: run.phase === "interlude"
? turn.kind === "interlude" && turn.round === run.currentRound
: run.phase === "summary"
? turn.kind === "summary"
: turn.kind === "vote",
);
if (phaseTurns.length === 0) break;

// 1) 结算在跑回合：回复落地 / 派发失败 / 认领超时回收。
let settled = false;
for (const turn of phaseTurns) {
if (turn.status === "dispatching") {
if (
!turn.userMessageId &&
Date.now() - turn.updatedAt.getTime() > 10 * 60_000
) {
const [reset] = await db
.update(schema.discussionTurns)
.set({ status: "pending", updatedAt: new Date()})
.where(
and(
eq(schema.discussionTurns.id, turn.id),
eq(schema.discussionTurns.status, "dispatching"),
eq(schema.discussionTurns.updatedAt, turn.updatedAt),
),
)
.returning({ id: schema.discussionTurns.id});
if (reset) settled = true;
}
continue;
}
if (turn.status!== "running" ||!turn.userMessageId) continue;
// 一轮多条：表态/聚焦从全部回复解析，成果指针认最新一条，
// 过程话先到不把票数算成空。
const turnReplies = await db
.select()
.from(schema.messages)
.where(
and(
eq(schema.messages.replyToId, turn.userMessageId),
eq(schema.messages.senderType, "member"),
eq(schema.messages.memberId, turn.memberId),
isNull(schema.messages.supersededAt),
),
)
.orderBy(asc(schema.messages.id));
const reply = turnReplies[turnReplies.length - 1];
if (reply) {
// 过程话先到暂缓结算，避免主持判定/总结按过程话解析。
if (await hubTurnLooksUnfinished(ctx, turn.userMessageId, turn.memberId, reply)) continue;
const replyText = turnReplies.map((row) => row.content).join("\n\n");
const voteMatch = replyText.match(
/\u3010表态\u3011\s*(赞成|保留|反对)/,
);
const [doneTurn] = await db
.update(schema.discussionTurns)
.set({
status: "done",
replyMessageId: reply.id,
vote: turn.kind === "vote"? (voteMatch?.[1]?? ""): "",
error: null,
updatedAt: new Date(),
})
.where(
and(
eq(schema.discussionTurns.id, turn.id),
eq(schema.discussionTurns.status, "running"),
),
)
.returning({ id: schema.discussionTurns.id});
if (doneTurn) {
settled = true;
// 内部指令的等待状态随回合结算清掉，不残留「等回复」。
await db
.update(schema.messages)
.set({ hostStatus: "replied" })
.where(eq(schema.messages.id, turn.userMessageId));
// 用量：真实 usage 优先；Hub/总管无 usage 时按
// 发送估算 + 回复文本估算，并如实标记含估算。
const [userMessage] = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, turn.userMessageId))
.limit(1);
const real = reply.usageTotalTokens;
const counted =
real??
(userMessage?.contextEstimatedTokens??
estimateTokens(userMessage?.content?? "")) +
estimateTokens(replyText);
const focusMatch = [
...replyText.matchAll(/\u3010聚焦问题\u3011\s*(.+)/g),
].pop();
await db
.update(schema.discussionRuns)
.set({
tokensUsed: sql`${schema.discussionRuns.tokensUsed} + ${counted}`,
tokensEstimated: run.tokensEstimated || real === null,
focusQuestion:
(turn.kind === "opening" || turn.kind === "interlude") &&
focusMatch?.[1]
? focusMatch[1].trim().slice(0, 300)
: run.focusQuestion,
summaryMessageId:
turn.kind === "summary"? reply.id: run.summaryMessageId,
updatedAt: new Date(),
})
.where(eq(schema.discussionRuns.id, run.id));
}
continue;
}
const [userMessage] = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, turn.userMessageId))
.limit(1);
const [directRow] = await db
.select()
.from(schema.directDispatches)
.where(
and(
eq(schema.directDispatches.userMessageId, turn.userMessageId),
eq(schema.directDispatches.memberId, turn.memberId),
),
)
.orderBy(desc(schema.directDispatches.id))
.limit(1);
const [hubRow] = await db
.select()
.from(schema.hubDispatches)
.where(
and(
eq(schema.hubDispatches.userMessageId, turn.userMessageId),
eq(schema.hubDispatches.memberId, turn.memberId),
),
)
.orderBy(desc(schema.hubDispatches.id))
.limit(1);
let failure: string | null = null;
if (directRow?.status === "failed") {
failure = `直连调用失败：${directRow.error?? "未知原因"}`;
} else if (directRow?.status === "cancelled") {
failure = "这一回合的等待已被停止";
} else if (hubRow?.status === "failed") {
failure = hubRow.error?? "Hub 派发失败";
} else if (userMessage?.hostStatus === "failed") {
failure = "这一回合没能派发成功";
} else if (userMessage?.hostStatus === "replied") {
failure = "队列已结束，但没有收到这位成员的回复";
} else if (!userMessage) {
failure = "这一回合的消息已不存在";
}
if (failure) {
const [failedTurn] = await db
.update(schema.discussionTurns)
.set({ status: "failed", error: failure, updatedAt: new Date()})
.where(
and(
eq(schema.discussionTurns.id, turn.id),
eq(schema.discussionTurns.status, "running"),
),
)
.returning({ id: schema.discussionTurns.id});
if (failedTurn) settled = true;
}
}
if (settled) {
advanced += 1;
continue;
}

// 1.5) 表态超时：已派发超 3 分钟没回复的成员记未表态
// （skipped），取消底层派发防迟到回复串进已收尾的讨论，
// 然后按已有票数计票。条件更新认领（status+updatedAt），
// 与回复落地结算竞态时只有一个能改这回合，绝不重复派活：
// 这里只取消等待，从不重新派发。
if (run.phase === "vote") {
let voteTimedOut = false;
let voteReplyLanded = false;
for (const turn of phaseTurns) {
if (turn.status !== "running") continue;
if (Date.now() - turn.updatedAt.getTime() <= DISCUSSION_VOTE_TIMEOUT_MS) {
continue;
}
if (turn.userMessageId) {
// 回复刚落地还没结算、或 Hub 回复已被同步认领正在入库：
// 不超时，下一轮迭代走正常结算把这票算上。
const [reply] = await db
.select({ id: schema.messages.id })
.from(schema.messages)
.where(
and(
eq(schema.messages.replyToId, turn.userMessageId),
eq(schema.messages.senderType, "member"),
eq(schema.messages.memberId, turn.memberId),
isNull(schema.messages.supersededAt),
),
)
.limit(1);
const [hubRow] = await db
.select({ hubReplyMessageId: schema.hubDispatches.hubReplyMessageId })
.from(schema.hubDispatches)
.where(
and(
eq(schema.hubDispatches.userMessageId, turn.userMessageId),
eq(schema.hubDispatches.memberId, turn.memberId),
),
)
.orderBy(desc(schema.hubDispatches.id))
.limit(1);
if (reply || hubRow?.hubReplyMessageId) {
voteReplyLanded = true;
continue;
}
}
const now = new Date();
const [skippedTurn] = await db
.update(schema.discussionTurns)
.set({
status: "skipped",
error: "表态超时（派发后 3 分钟未回复），未表态",
updatedAt: now,
})
.where(
and(
eq(schema.discussionTurns.id, turn.id),
eq(schema.discussionTurns.status, "running"),
eq(schema.discussionTurns.updatedAt, turn.updatedAt),
),
)
.returning({ id: schema.discussionTurns.id });
if (!skippedTurn) continue;
voteTimedOut = true;
if (turn.userMessageId) {
await db
.update(schema.directDispatches)
.set({ status: "cancelled", error: "表态超时，未表态", updatedAt: now })
.where(
and(
eq(schema.directDispatches.userMessageId, turn.userMessageId),
inArray(schema.directDispatches.status, ["pending", "processing"]),
),
);
await db
.update(schema.hubDispatches)
.set({ status: "failed", error: "表态超时，未表态", updatedAt: now })
.where(
and(
eq(schema.hubDispatches.userMessageId, turn.userMessageId),
inArray(schema.hubDispatches.status, ["pending", "processing"]),
isNull(schema.hubDispatches.hubReplyMessageId),
),
);
await db
.update(schema.messages)
.set({ hostStatus: "failed" })
.where(
and(
eq(schema.messages.id, turn.userMessageId),
inArray(schema.messages.hostStatus, ["pending", "processing"]),
),
);
}
}
if (voteTimedOut || voteReplyLanded) {
advanced += 1;
ctx.invalidateQueries();
continue;
}
}

const pending = phaseTurns.filter(
(turn) => turn.status === "pending",
);
const active = phaseTurns.some(
(turn) =>
turn.status === "running" || turn.status === "dispatching",
);
const overBudget = run.tokensUsed >= run.tokenBudget;
const overDeadline =
run.deadlineAt!== null && Date.now() > run.deadlineAt.getTime();

// 2) 护栏/提前结束：不再派新发言（在跑的等它落地），
// 直接转总结。开场与总结本身不受护栏拦截。
if (
(run.endReason || overBudget || overDeadline) &&
(run.phase === "round" || run.phase === "interlude")
) {
if (pending.length > 0) {
await db
.update(schema.discussionTurns)
.set({ status: "skipped", updatedAt: new Date()})
.where(
inArray(
schema.discussionTurns.id,
pending.map((turn) => turn.id),
),
);
advanced += 1;
continue;
}
if (!active) {
const reason =
run.endReason ||
(overBudget
? `已达 token 上限（约 ${Math.round(run.tokensUsed / 1000)}k/${Math.round(run.tokenBudget / 1000)}k）`
: "已达时长上限");
await db
.update(schema.discussionRuns)
.set({ phase: "summary", endReason: reason, updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(ctx, run, "summary", run.currentRound, [
run.hostMemberId?? 0,
]);
advanced += 1;
continue;
}
break;
}

// 3) 派发待派回合：第一轮与表态并行，第二轮起轮流
// （一位落地才派下一位，交锋看得到彼此），主持人回合单派。
if (pending.length > 0) {
if (run.phase === "vote" && (overBudget || overDeadline)) {
await db
.update(schema.discussionTurns)
.set({ status: "skipped", updatedAt: new Date()})
.where(
inArray(
schema.discussionTurns.id,
pending.map((turn) => turn.id),
),
);
advanced += 1;
continue;
}
const parallel =
run.phase === "vote" ||
(run.phase === "round" && run.currentRound === 1);
const toDispatch = parallel
? pending
: active
? []
: pending.slice(0, 1);
if (toDispatch.length === 0) break;
for (const turn of toDispatch) {
await dispatchDiscussionTurn(ctx, run, turn);
}
advanced += 1;
continue;
}
if (active) break;

// 4) 阶段全部终态：转下一阶段。
const doneCount = phaseTurns.filter(
(turn) => turn.status === "done",
).length;
const members = await loadMembers(ctx);
const hostId = run.hostMemberId?? members.find((m) => m.isHost)?.id;
if (run.phase === "opening") {
if (doneCount === 0) {
await db
.update(schema.discussionRuns)
.set({ status: "failed", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await discussionSystemNote(
ctx,
run,
`讨论没能开场：${phaseTurns[0]?.error?? "主持人没有回复"}。点输入框上方「重试」可重新开场，或直接停止这场讨论。`,
);
} else if (run.endReason) {
await db
.update(schema.discussionRuns)
.set({ phase: "summary", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(ctx, run, "summary", 0, [hostId?? 0]);
} else {
await db
.update(schema.discussionRuns)
.set({ phase: "round", currentRound: 1, updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(
ctx,
run,
"speech",
1,
parseTargetIds(run.memberIds),
);
}
advanced += 1;
continue;
}
if (run.phase === "round") {
const failedNames = phaseTurns
.filter((turn) => turn.status === "failed")
.map((turn) => {
const member = resolveMember(members, turn.memberId);
return member? vendorName(member): "成员";
});
if (failedNames.length > 0 && doneCount > 0) {
await discussionSystemNote(
ctx,
run,
`第 ${run.currentRound} 轮 ${failedNames.join("、")} 没能发言（${phaseTurns.find((turn) => turn.status === "failed")?.error?? "调用失败"}），讨论继续，不等他。`,
);
}
const anySpeechDone = turns.some(
(turn) => turn.kind === "speech" && turn.status === "done",
);
if (!anySpeechDone) {
await db
.update(schema.discussionRuns)
.set({ status: "failed", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await discussionSystemNote(
ctx,
run,
"讨论停住了：第一轮没有一位成员发言成功。检查成员连接后点输入框上方「重试」，或停止这场讨论。",
);
} else {
await db
.update(schema.discussionRuns)
.set({ phase: "interlude", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(
ctx,
run,
"interlude",
run.currentRound,
[hostId?? 0],
);
}
advanced += 1;
continue;
}
if (run.phase === "interlude") {
const interlude = phaseTurns[0];
let verdict = "";
if (interlude?.status === "done" && interlude.replyMessageId) {
const [reply] = await db
.select()
.from(schema.messages)
.where(eq(schema.messages.id, interlude.replyMessageId))
.limit(1);
verdict =
reply?.content.match(/\u3010判定\u3011\s*(继续|提前收尾|建议加轮)/)?.[1]??
"";
}
if (verdict === "建议加轮" && run.currentRound >= run.totalRounds) {
// 加轮必须 Wang 确认：停在这里等，不自动多烧。
await db
.update(schema.discussionRuns)
.set({ status: "awaiting_extension", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
ctx.invalidateQueries();
} else if (
verdict === "提前收尾" ||
run.currentRound >= run.totalRounds
) {
await db
.update(schema.discussionRuns)
.set({
phase: "summary",
endReason:
verdict === "提前收尾"
? "主持人判定观点已趋同，提前收尾省成本"
: run.endReason,
updatedAt: new Date(),
})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(ctx, run, "summary", run.currentRound, [
hostId?? 0,
]);
} else {
const nextRound = run.currentRound + 1;
await db
.update(schema.discussionRuns)
.set({
phase: "round",
currentRound: nextRound,
updatedAt: new Date(),
})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(
ctx,
run,
"speech",
nextRound,
parseTargetIds(run.memberIds),
);
}
advanced += 1;
continue;
}
if (run.phase === "summary") {
if (doneCount === 0) {
await db
.update(schema.discussionRuns)
.set({ status: "failed", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await discussionSystemNote(
ctx,
run,
`讨论总结没能生成：${phaseTurns[0]?.error?? "主持人没有回复"}。点输入框上方「重试」可重新总结。`,
);
} else {
await db
.update(schema.discussionRuns)
.set({ phase: "vote", updatedAt: new Date()})
.where(eq(schema.discussionRuns.id, run.id));
await createDiscussionTurns(
ctx,
run,
"vote",
run.currentRound,
parseTargetIds(run.memberIds),
);
}
advanced += 1;
continue;
}
// vote 阶段终态：计票收尾。
const tally = { 赞成: 0, 保留: 0, 反对: 0} as Record<string, number>;
for (const turn of phaseTurns) {
if (turn.vote && tally[turn.vote]!== undefined) {
tally[turn.vote] = (tally[turn.vote]?? 0) + 1;
}
}
const voted = phaseTurns.filter((turn) => turn.vote).length;
const unvotedNames = phaseTurns
.filter((turn) => !turn.vote)
.map((turn) => {
const member = resolveMember(members, turn.memberId);
return member ? vendorName(member) : "成员";
});
const voteTimedOut = phaseTurns.some((turn) =>
(turn.error ?? "").includes("表态超时"),
);
// 条件认领收尾：每分钟 syncDirect/syncHub 两个定时同步可能
// 并发推进同一场讨论，只有一个能把 running 改成 done 并发
// 计票提示，另一个直接跳过，不重复计票/发提示。
const [finishedRun] = await db
.update(schema.discussionRuns)
.set({ status: "done", phase: "done", updatedAt: new Date()})
.where(
and(
eq(schema.discussionRuns.id, run.id),
eq(schema.discussionRuns.status, "running"),
eq(schema.discussionRuns.phase, "vote"),
),
)
.returning({ id: schema.discussionRuns.id });
if (finishedRun) {
await discussionSystemNote(
ctx,
run,
voted > 0
? `讨论结束。成员表态：赞成 ${tally["赞成"]} · 保留 ${tally["保留"]} · 反对 ${tally["反对"]}${unvotedNames.length > 0 ? `（${unvotedNames.join("、")} 未表态${voteTimedOut ? "，表态超时按已有票数计票" : ""}）` : ""}。本场用量约 ${Math.round(run.tokensUsed / 1000)}k token${run.tokensEstimated? "（含估算）": ""}。`
: `讨论结束（成员未表态${unvotedNames.length > 0 ? `：${unvotedNames.join("、")}` : ""}${voteTimedOut ? "，表态超时" : overBudget || overDeadline ? "，已达成本/时长上限跳过表态" : ""}）。本场用量约 ${Math.round(run.tokensUsed / 1000)}k token${run.tokensEstimated? "（含估算）": ""}。`,
);
}
advanced += 1;
}
} catch {
// 单场讨论推进失败不阻断其他讨论与调用方；下一次同步重试。
}
}
return advanced;
}


// ---- 生图原地重生后台队列 -------------------------------------
// 2026-12-20 Wang 截图：msg296 生产重生在 post_submit 同步执行
// 撞 daemon 30 秒墙钟预算，接口已计费、图却没换上。重生改为
// 落库排队+后台认领执行（与直连派发同模式）：action 立即返回，
// 后台生成完成原地替换；每分钟定时 syncDirect 兜底认领过期
// lease，关页面也能跑完。付费仍走幂等账本，同意图只调一次。
type ImageRegenResult = {
  messageId: number;
  ok: boolean;
  skipped: boolean;
  detail: string;
  promptChars: number;
  aspectLabel: string;
};

const imageRegenPendingNote =
  "（正在后台重新生成新图，完成后原地替换这张旧图；生成期间旧图先保留）";

function stripImageRegenNotes(content: string): string {
  return content
    .replace(/（重新生成失败，旧图保留：[\s\S]*?）\s*$/, "")
    .replace(/（正在后台重新生成新图[\s\S]*?）\s*$/, "")
    .trim();
}

async function runImageRegenInPlace(
  ctx: Ctx,
  args: {
    messageIds: number[];
    onlyIfNotRegenerated: boolean;
    dryRun: boolean;
    intentFor: (messageId: number) => string;
  },
): Promise<ImageRegenResult[]> {
  const db = ctx.db<typeof schema>();
  await ensureSeed(ctx);
  const members = await loadMembers(ctx);
  type Prepared =
    | { kind: "result"; result: ImageRegenResult }
    | {
        kind: "generated";
        messageId: number;
        reply: MessageRow;
        seat: MemberRow;
        modelName: string;
        startedMs: number;
        generated: Awaited<ReturnType<typeof paidImageCall>>;
      }
    | {
        kind: "failed";
        messageId: number;
        reply: MessageRow;
        seat: MemberRow;
        detail: string;
      };
  // 第一阶段并行生成：两个生图座位串行各等几十秒、失败再叠
  // 超时，容易撞上后台任务上限被中途掐掉且无声无息（实证
  // 2026-12-19 msg296 Gemini 未重生、msg297 OpenAI 已重生，
  // 失败原因没留任何记录）。生成并行，落库串行（见第二阶段）。
  const prepared: Prepared[] = await Promise.all(
    args.messageIds.map(async (messageId): Promise<Prepared> => {
      const [reply] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, messageId))
        .limit(1);
      if (
        !reply ||
        reply.senderType !== "member" ||
        reply.memberId === null ||
        reply.replyToId === null ||
        reply.sessionId === null
      ) {
        return {
          kind: "result",
          result: {
            messageId,
            ok: false,
            skipped: false,
            detail: "找不到这条成员回复，未做任何改动",
            promptChars: 0,
            aspectLabel: "",
          },
        };
      }
      const seat = resolveMember(members, reply.memberId);
      if (!seat || !isImageSeat(seat) || !seat.enabled) {
        return {
          kind: "result",
          result: {
            messageId,
            ok: false,
            skipped: false,
            detail: "这条回复不是生图座位的，未做任何改动",
            promptChars: 0,
            aspectLabel: "",
          },
        };
      }
      const alreadyRegenerated =
        reply.editHistory.includes("已原地替换") ||
        reply.content.includes("实际发给生图 API 的 prompt 见发送预览");
      if (args.onlyIfNotRegenerated && alreadyRegenerated) {
        return {
          kind: "result",
          result: {
            messageId,
            ok: true,
            skipped: true,
            detail: "这条已经原地重生过，跳过不重复生成",
            promptChars: 0,
            aspectLabel: "",
          },
        };
      }
      const [userMessage] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, reply.replyToId))
        .limit(1);
      if (!userMessage) {
        return {
          kind: "result",
          result: {
            messageId,
            ok: false,
            skipped: false,
            detail: "原问题已不存在，未做任何改动",
            promptChars: 0,
            aspectLabel: "",
          },
        };
      }
      if (!isApiDirectReady(seat)) {
        return {
          kind: "failed",
          messageId,
          reply,
          seat,
          detail: "生图座位直连未就绪（Key/地址），旧图保留不动",
        };
      }
      // 用原问题上的模型快照重生（与回复标注一致），没有快照
      // 才用座位当前选择；此前用座位基础模型，标签与实际不符。
      const modelName =
        parseTargetModels(userMessage.targetModels)[String(seat.id)] ??
        selectedModelOf(seat);
      const seatForCall = withModelSnapshot(seat, modelName);
      if (args.dryRun) {
        const plan = await planImageCall(ctx, userMessage);
        return {
          kind: "result",
          result: {
            messageId,
            ok: true,
            skipped: true,
            detail: `dryRun：未调用生图 API、未改数据。模型 ${modelName}，提炼 prompt ${plan.prompt.length} 字（${plan.sourceLabel}，画幅 ${plan.aspectLabel}），幂等键锚点消息 #${messageId}+prompt 哈希 ${strongHash(plan.prompt)}+意图 ${args.intentFor(messageId)}。真实执行时同键只许一次付费调用。`,
            promptChars: plan.prompt.length,
            aspectLabel: plan.aspectLabel,
          },
        };
      }
      try {
        const apiKey = await decryptSecretSmart(
          ctx,
          seat.apiKeyCipher ?? "",
          seat.apiKeyIv ?? "",
          seat.apiKeyEncKey ?? "",
        );
        const attachments =
          (await loadAttachmentsByMessage(ctx, [userMessage.id], true)).get(
            userMessage.id,
          ) ?? [];
        const startedMs = Date.now();
        let generated: Awaited<ReturnType<typeof paidImageCall>>;
        const intent = args.intentFor(messageId);
        try {
          generated = await paidImageCall(ctx, {
            member: seatForCall,
            apiKey,
            userMessage,
            attachments,
            anchorMessageId: messageId,
            intent,
          });
        } catch (firstError) {
          const firstMessage =
            firstError instanceof Error ? firstError.message : "";
          // 只有 429（限流、明确未出图未计费，claim 已释放）
          // 才自动重试一次；5xx/超时结果未知、服务端可能已
          // 生成并计费，自动重调就是二次计费（2026-12-19
          // 后台多次 $0.09），不重试，失败原因留痕等用户
          // 手动再点（新意图键）。
          if (!/接口返回 429/.test(firstMessage)) throw firstError;
          await new Promise((resolve) => setTimeout(resolve, 3000));
          generated = await paidImageCall(ctx, {
            member: seatForCall,
            apiKey,
            userMessage,
            attachments,
            anchorMessageId: messageId,
            intent,
          });
        }
        return {
          kind: "generated",
          messageId,
          reply,
          seat,
          modelName,
          startedMs,
          generated,
        };
      } catch (error) {
        return {
          kind: "failed",
          messageId,
          reply,
          seat,
          detail: `生成失败，旧图保留不动：${error instanceof Error ? error.message : "未知错误"}`,
        };
      }
    }),
  );
  // 第二阶段串行落库：同一原问题的发送快照是读-改-写，
  // 并行写会互相覆盖；健康计数也要读最新行再累加。
  const results: ImageRegenResult[] = [];
  for (const item of prepared) {
    if (item.kind === "result") {
      results.push(item.result);
      continue;
    }
    const { reply, seat } = item;
    if (item.kind === "failed") {
      // 失败必须留痕：原因写进原消息正文（旧图不动），
      // 座位健康记录同步记一次失败，不再无声无息。
      const baseContent = stripImageRegenNotes(reply.content);
      const note = `（重新生成失败，旧图保留：${item.detail.replace(/^生成失败，旧图保留不动：/, "")}。可再点「重新生成」重试）`;
      await db
        .update(schema.messages)
        .set({ content: [baseContent, note].filter(Boolean).join("\n") })
        .where(eq(schema.messages.id, reply.id));
      const [freshSeat] = await db
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, seat.id))
        .limit(1);
      if (freshSeat) {
        await db
          .update(schema.members)
          .set({
            apiDirectLastError: item.detail,
            apiDirectFailCount: freshSeat.apiDirectFailCount + 1,
            apiDirectLastFailAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(schema.members.id, seat.id));
      }
      results.push({
        messageId: item.messageId,
        ok: false,
        skipped: false,
        detail: item.detail,
        promptChars: 0,
        aspectLabel: "",
      });
      continue;
    }
    const { generated, modelName, startedMs } = item;
    // 生成成功才动旧图：旧附件解绑归档（不进画廊/上下文），
    // 旧正文进 editHistory 旧版本，新图绑回原消息。
    const oldAttachments = await db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, reply.id));
    const history = parseEditHistory(reply.editHistory);
    history.push({
      content:
        stripImageRegenNotes(reply.content) ||
        `（旧版本图片，附件 ${oldAttachments.map((row) => `#${row.id}`).join("、") || "无"}，已原地替换）`,
      editedAt: new Date().toISOString(),
    });
    const newAttachmentIds: number[] = [];
    for (const image of generated.images.slice(0, 1)) {
      newAttachmentIds.push(
        await storeReplyAttachment(ctx, {
          sessionId: reply.sessionId ?? 0,
          messageId: reply.id,
          dataBase64: image.dataBase64,
          filename: image.filename,
          mimeType: image.mimeType,
          origin: "generated",
        }),
      );
    }
    // 新图落库成功后才卸旧图：中途失败旧图仍绑在原消息上。
    if (oldAttachments.length > 0) {
      await db
        .update(schema.attachments)
        .set({ messageId: null, origin: "superseded" })
        .where(
          inArray(
            schema.attachments.id,
            oldAttachments.map((row) => row.id),
          ),
        );
    }
    const durationMs = Date.now() - startedMs;
    await db
      .update(schema.messages)
      .set({
        content: generated.content,
        senderModel:
          modelOptionFor(seat, modelName)?.label ?? reply.senderModel,
        editHistory: JSON.stringify(history),
        durationMs,
        usageInputTokens: generated.usage?.inputTokens ?? null,
        usageOutputTokens: generated.usage?.outputTokens ?? null,
        usageTotalTokens: generated.usage?.totalTokens ?? null,
        route: "api-direct",
      })
      .where(eq(schema.messages.id, reply.id));
    const [freshSeat] = await db
      .select()
      .from(schema.members)
      .where(eq(schema.members.id, seat.id))
      .limit(1);
    if (freshSeat) {
      const successCount = freshSeat.apiDirectSuccessCount + 1;
      await db
        .update(schema.members)
        .set({
          apiDirectLastOkAt: new Date(),
          apiDirectLastError: null,
          apiDirectLastMs: durationMs,
          apiDirectAvgMs:
            freshSeat.apiDirectAvgMs === null
              ? durationMs
              : Math.round(
                  (freshSeat.apiDirectAvgMs *
                    freshSeat.apiDirectSuccessCount +
                    durationMs) /
                    successCount,
                ),
          apiDirectSuccessCount: successCount,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, seat.id));
    }
    // 实际 prompt 更新进原问题发送快照，预览可核对。重读
    // 原问题，避免并行生成的另一座位刚更新的快照被覆盖。
    if (reply.replyToId !== null && reply.sessionId !== null) {
      const [freshUserMessage] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, reply.replyToId))
        .limit(1);
      const snapshot = parseContextSnapshot(
        freshUserMessage?.contextSnapshot ?? "",
      );
      if (freshUserMessage && snapshot.length > 0) {
        const sessionHistory = (
          await loadSessionHistory(ctx, reply.sessionId)
        ).filter((row) => row.id < freshUserMessage.id);
        const updated = snapshot.map((entry) =>
          entry.memberId === seat.id
            ? imageSeatAssembly(
                entry,
                sessionHistory,
                freshUserMessage.content,
                freshUserMessage.quoteExcerpt ?? "",
                freshUserMessage.quoteMessageId ?? null,
                quotesOfRow(freshUserMessage),
              )
            : entry,
        );
        await db
          .update(schema.messages)
          .set({ contextSnapshot: JSON.stringify(updated) })
          .where(eq(schema.messages.id, freshUserMessage.id));
      }
    }
    results.push({
      messageId: item.messageId,
      ok: true,
      skipped: false,
      detail: generated.reused
        ? `同一次重生已生成过，复用幂等账本结果图原地替换（附件 ${newAttachmentIds.map((id) => `#${id}`).join("、")}），未再次调用生图 API、未重复计费`
        : `已原地替换为新图（附件 ${newAttachmentIds.map((id) => `#${id}`).join("、")}），旧图归档为旧版本，会话未新增消息`,
      promptChars: generated.plan.prompt.length,
      aspectLabel: generated.plan.aspectLabel,
    });
  }
  ctx.invalidateQueries();
  return results;
}

async function processImageRegenJobs(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const candidates = await db
    .select()
    .from(schema.imageRegenJobs)
    .where(
      or(
        eq(schema.imageRegenJobs.status, "pending"),
        and(
          eq(schema.imageRegenJobs.status, "processing"),
          lt(schema.imageRegenJobs.leaseExpiresAt, now),
        ),
      ),
    )
    .orderBy(asc(schema.imageRegenJobs.id))
    .limit(4);
  let processed = 0;
  for (const job of candidates) {
    if (job.attempts >= 3) {
      await db
        .update(schema.imageRegenJobs)
        .set({
          status: "failed",
          error: "后台执行多次中断，已停止自动重试（防重复计费）",
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.imageRegenJobs.id, job.id),
            eq(schema.imageRegenJobs.attempts, job.attempts),
            or(
              eq(schema.imageRegenJobs.status, "pending"),
              and(
                eq(schema.imageRegenJobs.status, "processing"),
                lt(schema.imageRegenJobs.leaseExpiresAt, now),
              ),
            ),
          ),
        );
      continue;
    }
    const [claimed] = await db
      .update(schema.imageRegenJobs)
      .set({
        status: "processing",
        attempts: job.attempts + 1,
        // 租约 330s > 生图请求超时 280s，慢生图不会租约先过期
        // 被另一 worker 重抢；执行中另有心跳续租。
        leaseExpiresAt: new Date(Date.now() + 330_000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.imageRegenJobs.id, job.id),
          or(
            eq(schema.imageRegenJobs.status, "pending"),
            and(
              eq(schema.imageRegenJobs.status, "processing"),
              lt(schema.imageRegenJobs.leaseExpiresAt, now),
            ),
          ),
        ),
      )
      .returning({ id: schema.imageRegenJobs.id });
    if (!claimed) continue;
    processed += 1;
    const jobAttempt = job.attempts + 1;
    const jobOwnerWhere = and(
      eq(schema.imageRegenJobs.id, job.id),
      eq(schema.imageRegenJobs.status, "processing"),
      eq(schema.imageRegenJobs.attempts, jobAttempt),
    );
    const jobHeartbeat = setInterval(() => {
      void db
        .update(schema.imageRegenJobs)
        .set({
          leaseExpiresAt: new Date(Date.now() + 330_000),
          updatedAt: new Date(),
        })
        .where(jobOwnerWhere)
        .catch((error: unknown) => {
          console.error("[roundtable] 生图重生心跳续租失败", error);
        });
    }, 60_000);
    try {
      const results = await runImageRegenInPlace(ctx, {
        messageIds: [job.messageId],
        onlyIfNotRegenerated: job.onlyIfNotRegenerated,
        dryRun: false,
        intentFor: () => job.intent,
      });
      const first = results[0];
      await db
        .update(schema.imageRegenJobs)
        .set({
          status: first?.ok ? "done" : "failed",
          error: first?.ok ? "" : (first?.detail ?? "重新生成失败"),
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(jobOwnerWhere);
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "重新生成执行异常";
      await db
        .update(schema.imageRegenJobs)
        .set({
          status: "failed",
          error: detail,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(jobOwnerWhere)
        .catch((updateError: unknown) => {
          console.error("[roundtable] 生图重生失败状态写入出错", updateError);
        });
      // 异常也要留痕到原消息，不无声无息。
      const [reply] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, job.messageId))
        .limit(1)
        .catch(() => []);
      if (reply) {
        const base = stripImageRegenNotes(reply.content);
        await db
          .update(schema.messages)
          .set({
            content: [
              base,
              `（重新生成失败，旧图保留：${detail}。可再点「重新生成」重试）`,
            ]
              .filter(Boolean)
              .join("\n"),
          })
          .where(eq(schema.messages.id, reply.id))
          .catch((updateError: unknown) => {
            console.error("[roundtable] 生图重生失败留痕写入出错", updateError);
          });
      }
    } finally {
      clearInterval(jobHeartbeat);
    }
  }
  if (processed > 0) ctx.invalidateQueries();
  return processed;
}

function kickImageRegenJobs(ctx: Ctx): void {
  void processImageRegenJobs(ctx).catch(backgroundError("生图重生后台队列", undefined));
}

function toExecution(row: ExecutionRow, members: MemberRow[]): z.infer<typeof executionSchema> {
  const member = members.find((m) => m.id === row.memberId);
  return { id: row.id, userMessageId: row.userMessageId, sessionId: row.sessionId, memberId: row.memberId,
    memberName: member ? vendorName(member) : `#${row.memberId}`, revision: row.revision, attempt: row.attempt,
    route: row.route, status: row.status, replyMessageId: row.replyMessageId, error: row.error,
    estimatedInputTokens: row.estimatedInputTokens, reservedTokens: row.reservedTokens,
    actualTotalTokens: row.actualTotalTokens, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}
type PlanRow = typeof schema.planRuns.$inferSelect;
type PlanStepRow = typeof schema.planSteps.$inferSelect;
function toPlan(row: PlanRow, steps: PlanStepRow[], members: MemberRow[]): z.infer<typeof planSchema> {
  return { id: row.id, sessionId: row.sessionId, title: row.title, goal: row.goal, status: row.status,
    sourceContent: row.sourceContent, budgetTokens: row.budgetTokens, reservedTokens: row.reservedTokens,
    actualTokens: row.actualTokens, chainId: row.chainId,
    steps: steps.filter((st) => st.planId === row.id).sort((a,b)=>a.stepIndex-b.stepIndex || a.id-b.id).map((st) => {
      const ids = parseTargetIds(st.memberIds);
      return { id: st.id, planId: st.planId, stepIndex: st.stepIndex, title: st.title, instruction: st.instruction,
        memberIds: ids, memberNames: ids.map((id) => { const m = members.find((x)=>x.id===id); return m ? vendorName(m) : `#${id}`; }),
        toolsEnabled: st.toolsEnabled, expectedOutput: st.expectedOutput, estimatedTokens: st.estimatedTokens,
        status: st.status, userMessageId: st.userMessageId, replyMessageId: st.replyMessageId, error: st.error };
    }), createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}
function toCheckpoint(row: typeof schema.checkpoints.$inferSelect): z.infer<typeof checkpointSchema> {
  let evidence: number[] = [];
  try { const parsed = JSON.parse(row.evidenceMessageIds); if (Array.isArray(parsed)) evidence = parsed.filter((x): x is number => typeof x === "number"); } catch { evidence = []; }
  return { id: row.id, sessionId: row.sessionId, title: row.title, note: row.note, messageId: row.messageId,
    summaryVersion: row.summaryVersion, summaryUpToMessageId: row.summaryUpToMessageId, planId: row.planId,
    evidenceMessageIds: evidence, createdAt: row.createdAt.toISOString(),
    hasSummary: row.summaryText.trim().length > 0 && row.summaryUpToMessageId !== null };
}
async function advancePlans(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const plans = await db.select().from(schema.planRuns).where(eq(schema.planRuns.status, "running")).orderBy(asc(schema.planRuns.id)).limit(10);
  let advanced = 0;
  for (const plan of plans) {
    const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id)).orderBy(asc(schema.planSteps.stepIndex), asc(schema.planSteps.id));
    const running = steps.find((st) => st.status === "running");
    if (running?.userMessageId) {
      const execs = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.userMessageId, running.userMessageId));
      const replies = await db.select().from(schema.messages).where(and(eq(schema.messages.replyToId, running.userMessageId), eq(schema.messages.senderType, "member"), isNull(schema.messages.supersededAt)));
      const active = execs.some((e) => ["pending","processing"].includes(e.status));
      if (active) continue;
      const memberIds = parseTargetIds(running.memberIds);
      const repliedMembers = new Set(replies.map((r) => r.memberId));
      const allReplied = memberIds.length > 0 && memberIds.every((id) => repliedMembers.has(id));
      if (allReplied) {
        // CAS 认领完成转移：并发 advancePlans 只有一个能把步骤
        // running→done 并记账，actual 不会重复累加。
        const [claimedDone] = await db.update(schema.planSteps).set({ status: "done", replyMessageId: replies[replies.length-1]?.id ?? null, error: null, updatedAt: new Date() }).where(and(eq(schema.planSteps.id, running.id), eq(schema.planSteps.status, "running"))).returning({ id: schema.planSteps.id });
        if (claimedDone) {
          // 真实 usage 缺失（中转/直连没回传）时按派发前预留记账，
          // 不能按 0 计让预算永远不消耗。
          const actual = execs.reduce((sum, e) => sum + (e.actualTotalTokens ?? e.reservedTokens ?? 0), 0);
          await db.update(schema.planRuns).set({ actualTokens: sql`${schema.planRuns.actualTokens} + ${actual}`, updatedAt: new Date() }).where(eq(schema.planRuns.id, plan.id));
          advanced += 1;
        }
      } else if (execs.length > 0 || replies.length === 0) {
        const err = execs.find((e)=>e.error)?.error ?? "这一步没有完成";
        const [claimedFailed] = await db.update(schema.planSteps).set({ status: "failed", error: err, updatedAt: new Date() }).where(and(eq(schema.planSteps.id, running.id), eq(schema.planSteps.status, "running"))).returning({ id: schema.planSteps.id });
        if (claimedFailed) {
          await db.update(schema.planRuns).set({ status: "paused", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), eq(schema.planRuns.status, "running")));
          advanced += 1;
        }
        continue;
      } else continue;
    }
    const freshSteps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id)).orderBy(asc(schema.planSteps.stepIndex), asc(schema.planSteps.id));
    if (freshSteps.every((st) => ["done","skipped"].includes(st.status))) {
      // 完成转移 CAS running→done：并发进入只有一个能转移，
      // 自动检查点是转移的副作用，最多一条（再按 planId 查重兜底）。
      const [claimedPlan] = await db.update(schema.planRuns).set({ status: "done", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), eq(schema.planRuns.status, "running"))).returning({ id: schema.planRuns.id });
      if (!claimedPlan) continue;
      const evidence = freshSteps.map((st)=>st.replyMessageId).filter((id): id is number => id !== null);
      const [existingCheckpoint] = await db.select({ id: schema.checkpoints.id }).from(schema.checkpoints).where(eq(schema.checkpoints.planId, plan.id)).limit(1);
      if (!existingCheckpoint) {
        await db.insert(schema.checkpoints).values({ sessionId: plan.sessionId, title: `计划完成：${plan.title}`, note: "计划全部步骤完成自动检查点。已发出的外部操作与费用不会因回滚而撤销。", messageId: evidence[evidence.length-1] ?? null, planId: plan.id, evidenceMessageIds: JSON.stringify(evidence) }).catch(() => undefined);
      }
      advanced += 1;
      continue;
    }
    // 已有步骤在执行（含刚认领、userMessageId 还没写回的窗口）：
    // 不提前派下一步，避免并发 advancePlans 把步骤并行派出。
    if (freshSteps.some((st) => st.status === "running")) continue;
    // 顺序门：只推进最早的未完成步骤。中间步 failed/cancelled
    // 时绝不跳过它先发后面的 pending——后面的步骤依赖前面的
    // 成果，跳步会让计划在错误上下文上继续、最后又因中间步
    // failed 暂停。最早未完成步是 failed/cancelled 就落回
    // paused 等 addBudget/retryStep 重置它（不变式：running
    // 的计划必须有可推进或在执行的步骤，不永久卡 running）。
    const head = freshSteps.find((st) => st.status !== "done" && st.status !== "skipped");
    if (!head || head.status === "failed" || head.status === "cancelled") {
      if (freshSteps.length > 0 && freshSteps.every((st) => ["cancelled","done","skipped"].includes(st.status))) {
        await db.update(schema.planRuns).set({ status: "cancelled", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), eq(schema.planRuns.status, "running")));
      } else {
        await db.update(schema.planRuns).set({ status: "paused", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), eq(schema.planRuns.status, "running")));
      }
      advanced += 1;
      continue;
    }
    const next = head;
    const prevDone = freshSteps.filter((st) => st.status === "done" && st.replyMessageId !== null);
    let prevText = "";
    if (prevDone.length > 0) {
      const prevReplies = await db.select().from(schema.messages).where(inArray(schema.messages.id, prevDone.map((st)=>st.replyMessageId as number)));
      prevText = prevReplies.map((r)=>`「上一步成果（${r.senderName}）」\n${r.content}`).join("\n\n");
    }
    const [claimed] = await db.update(schema.planSteps).set({ status: "running", error: null, updatedAt: new Date() }).where(and(eq(schema.planSteps.id, next.id), inArray(schema.planSteps.status, ["pending","draft"]))).returning();
    if (!claimed) continue;
    try {
      // 预算是跨步骤累计状态：plan 是函数开头读的旧行，上一步
      // actualTokens 刚用 SQL 自增写回，必须重读 DB 当前值再算
      // 剩余预算，否则第二步仍按全额预算派出。
      const [freshPlan] = await db.select({ budgetTokens: schema.planRuns.budgetTokens, actualTokens: schema.planRuns.actualTokens }).from(schema.planRuns).where(eq(schema.planRuns.id, plan.id)).limit(1);
      const budgetTokens = freshPlan?.budgetTokens ?? plan.budgetTokens;
      const actualTokens = freshPlan?.actualTokens ?? plan.actualTokens;
      const remainingBudget = budgetTokens !== null ? Math.max(0, budgetTokens - actualTokens) : null;
      const result = await performSend(ctx, {
        sessionId: plan.sessionId,
        content: prevText ? `${prevText}\n\n「计划第 ${next.stepIndex} 步：${next.title}」${next.instruction}` : next.instruction,
        targetMemberIds: parseTargetIds(next.memberIds), attachmentIds: [], quoteMessageId: null, quoteExcerpt: "",
        roundKind: "", chainMode: "parallel", clientRequestKey: `plan:${plan.id}:step:${next.id}:${Date.now()}`,
        skillAuto: true, planId: plan.id, planStepId: next.id,
        budgetTokens: remainingBudget, costConfirmed: false,
      });
      await db.update(schema.planSteps).set({ userMessageId: result.messageId, updatedAt: new Date() }).where(eq(schema.planSteps.id, next.id));
      if (result.hostStatus === "failed" || result.hostStatus === "cancelled") {
        await db.batch([
          db.update(schema.planSteps).set({ status: "failed", error: "这一步派发被预算或路线拦截，见会话说明", updatedAt: new Date() }).where(eq(schema.planSteps.id, next.id)),
          db.update(schema.planRuns).set({ status: "paused", updatedAt: new Date() }).where(eq(schema.planRuns.id, plan.id)),
        ]);
      }
      advanced += 1;
    } catch (error) {
      await db.batch([
        db.update(schema.planSteps).set({ status: "failed", error: error instanceof Error ? error.message : "这一步没能发出去", updatedAt: new Date() }).where(eq(schema.planSteps.id, next.id)),
        db.update(schema.planRuns).set({ status: "paused", updatedAt: new Date() }).where(eq(schema.planRuns.id, plan.id)),
      ]);
      advanced += 1;
    }
  }
  if (advanced > 0) ctx.invalidateQueries();
  return advanced;
}

export const Actions = {
  getState: defineAction({
    description:
      "读取圆桌空间的全局成员名单（含灵魂文本与总管同步的额度/Hub 状态）、会话列表、指定会话（不传则最近更新的会话）的消息记录，以及指挥台的审批事项与任务看板。",
    request: z.object({
      sessionId: z.number().int().positive().nullable().default(null),
      // 分页：传最旧已加载消息 id，返回它之前的上一页（增量同步靠
      // 前端只轮询最近窗口 + 流式部分内容，历史按需加载）。
      beforeMessageId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      members: z.array(memberSchema),
      sessions: z.array(sessionSchema),
      activeSessionId: z.number(),
      messages: z.array(messageSchema),
      pendingHostCount: z.number(),
      totalPendingHostCount: z.number(),
      pendingImageRegenCount: z.number().default(0),
      // 近 30 分钟内首条回复已到、还在跟随同轮结论的 Hub 派发
      // 数：前端据此保持 1 秒 syncHub 快轮询，过程话之后的结论
      // 不等 30 秒空闲轮（回流提速）。
      hubFollowUpActiveCount: z.number().default(0),
      approvals: z.array(approvalSchema),
      pendingApprovalCount: z.number(),
      tasks: z.array(taskSchema),
      activity: z.array(activitySchema),
      hub: hubStatusSchema,
      sessionModelSelections: z.record(z.string(), z.string()),
      context: contextInfoSchema,
      hasMoreMessages: z.boolean(),
      oldestMessageId: z.number().nullable(),
      // 全局圆桌背景与服务端排队发送（pending/sending/failed，
      // 跨设备可见，回复齐了后台自动发出）。
      globalContext: z.object({
        text: z.string(),
        updatedAt: z.string().nullable(),
      }),
      // Skills 技能包库（含流水线模板）：指挥台管理、发送预览
      // 自动匹配、命令面板与 /skill 指定都读这一份。
      skills: z.array(skillSchema),
      // 联网搜索配置状态（只暴露状态，Key 永不下发）。
      toolConfig: z.object({
        searchProvider: z.enum(["", "tavily", "brave"]),
        searchKeySaved: z.boolean(),
        searchLastOkAt: z.string().nullable(),
        searchLastError: z.string().nullable(),
      }),
      queuedSends: z.array(
        z.object({
          id: z.number(),
          sessionId: z.number(),
          content: z.string(),
          targetMemberIds: z.array(z.number()),
          quotes: z
            .array(
              z.object({
                messageId: z.number(),
                senderName: z.string(),
                excerpt: z.string(),
              }),
            )
            .default([]),
          status: z.enum(["pending", "sending", "failed"]),
          error: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
      // 当前会话最近的链式流水线（步骤标记、等待行步数、失败
      // 重试入口都据此渲染）。
      chains: z.array(
        z.object({
          id: z.number(),
          sessionId: z.number(),
          status: z.enum(["running", "done", "failed", "cancelled"]),
          currentStep: z.number(),
          totalSteps: z.number(),
          // 用户发布的接力原命令：第一步气泡显示原句，不显示
          // 被切开的半句指令。
          originalContent: z.string().default(""),
          steps: z.array(
            z.object({
              stepIndex: z.number(),
              memberId: z.number(),
              instruction: z.string(),
              status: z.enum([
                "pending",
                "dispatching",
                "running",
                "done",
                "failed",
                "cancelled",
              ]),
              userMessageId: z.number().nullable(),
              replyMessageId: z.number().nullable(),
              error: z.string().nullable(),
            }),
          ),
          createdAt: z.string(),
        }),
      ),
      // 当前会话最近的自主讨论（状态条、回合徽标、表态计票据此渲染）。
      discussions: z.array(
        z.object({
          id: z.number(),
          sessionId: z.number(),
          topic: z.string(),
          status: z.enum([
            "running",
            "awaiting_extension",
            "done",
            "cancelled",
            "failed",
          ]),
          phase: z.enum([
            "opening",
            "round",
            "interlude",
            "summary",
            "vote",
            "done",
          ]),
          currentRound: z.number(),
          totalRounds: z.number(),
          memberIds: z.array(z.number()),
          roles: z.record(z.string(), z.string()),
          focusQuestion: z.string(),
          endReason: z.string(),
          tokenBudget: z.number(),
          tokensUsed: z.number(),
          tokensEstimated: z.boolean(),
          estimatedTokens: z.number(),
          deadlineAt: z.string().nullable(),
          summaryMessageId: z.number().nullable(),
          turns: z.array(
            z.object({
              kind: z.enum([
                "opening",
                "speech",
                "interlude",
                "summary",
                "vote",
              ]),
              round: z.number(),
              memberId: z.number(),
              role: z.string(),
              status: z.enum([
                "pending",
                "dispatching",
                "running",
                "done",
                "failed",
                "cancelled",
                "skipped",
              ]),
              userMessageId: z.number().nullable(),
              replyMessageId: z.number().nullable(),
              vote: z.string(),
              error: z.string().nullable(),
            }),
          ),
          createdAt: z.string(),
        }),
      ),
      executions: z.array(executionSchema),
      plans: z.array(planSchema),
      checkpoints: z.array(checkpointSchema),
      timeline: z.array(timelineSchema),
      cost: z.object({
        budgetTokens: z.number().nullable(), usedTokens: z.number(), reservedTokens: z.number(),
        estimatedNextTokens: z.number(), planModeEnabled: z.boolean(),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const sessionRows = await db
        .select()
        .from(schema.sessions)
        .orderBy(desc(schema.sessions.updatedAt), desc(schema.sessions.id));

      // 会话列表摘要走 SQL 聚合，不再全表扫描 messages：
      // getState 每 1-2 秒轮询一次，全表拉取随历史增长线性变慢。
      // 聚合（条数/等待/用量）+ 每会话最后一条（预览）+ 活动流
      // 最近 160 条，三条有界查询替代整表。
      const sessionRowById = new Map(
        sessionRows.map((session) => [session.id, session]),
      );
      type SessionAggRow = {
        sessionId: number;
        messageCount: number;
        pendingHostCount: number;
        usageInputTokens: number;
        usageOutputTokens: number;
        usageTotalTokens: number;
      };
      const aggRows = await db.all<SessionAggRow>(sql`
        SELECT
          session_id AS sessionId,
          COUNT(*) AS messageCount,
          SUM(CASE WHEN round_kind <> 'discussion'
            AND host_status IN ('pending', 'processing')
            THEN 1 ELSE 0 END) AS pendingHostCount,
          COALESCE(SUM(usage_input_tokens), 0) AS usageInputTokens,
          COALESCE(SUM(usage_output_tokens), 0) AS usageOutputTokens,
          COALESCE(SUM(usage_total_tokens), 0) AS usageTotalTokens
        FROM messages
        WHERE superseded_at IS NULL AND session_id IS NOT NULL
        GROUP BY session_id
      `);
      const aggBySession = new Map(aggRows.map((row) => [row.sessionId, row]));
      type LastMessageRow = {
        id: number;
        sessionId: number;
        senderName: string;
        senderType: string;
        content: string;
        createdAtMs: number;
      };
      // 每会话最后一条：优先非「讨论内部指令」的最后一条，
      // 没有才用任意最后一条（与旧全表扫描语义一致）。
      const lastPreferredRows = await db.all<LastMessageRow>(sql`
        SELECT id, session_id AS sessionId, sender_name AS senderName,
          sender_type AS senderType, substr(content, 1, 240) AS content,
          created_at AS createdAtMs
        FROM messages
        WHERE superseded_at IS NULL AND session_id IS NOT NULL
          AND NOT (sender_type = 'user' AND round_kind = 'discussion')
          AND id IN (
            SELECT MAX(id) FROM messages
            WHERE superseded_at IS NULL AND session_id IS NOT NULL
              AND NOT (sender_type = 'user' AND round_kind = 'discussion')
            GROUP BY session_id
          )
      `);
      const lastAnyRows = await db.all<LastMessageRow>(sql`
        SELECT id, session_id AS sessionId, sender_name AS senderName,
          sender_type AS senderType, substr(content, 1, 240) AS content,
          created_at AS createdAtMs
        FROM messages
        WHERE superseded_at IS NULL AND session_id IS NOT NULL
          AND id IN (
            SELECT MAX(id) FROM messages
            WHERE superseded_at IS NULL AND session_id IS NOT NULL
            GROUP BY session_id
          )
      `);
      const lastBySession = new Map<number, LastMessageRow>();
      for (const row of lastAnyRows) lastBySession.set(row.sessionId, row);
      for (const row of lastPreferredRows) {
        lastBySession.set(row.sessionId, row);
      }
      const summaries = sessionRows.map((session) => {
        const agg = aggBySession.get(session.id);
        const last = lastBySession.get(session.id);
        const preview = last
          ? last.senderType === "system"
            ? last.content
            : `${last.senderName}：${last.content}`
          : "";
        return {
          id: session.id,
          title: session.title,
          directMemberId: session.directMemberId,
          createdAt: session.createdAt.toISOString(),
          updatedAt: session.updatedAt.toISOString(),
          lastMessagePreview: preview.replace(/\s+/g, " ").slice(0, 80),
          lastMessageAt: last
            ? new Date(last.createdAtMs).toISOString()
            : null,
          messageCount: agg?.messageCount ?? 0,
          pendingHostCount: agg?.pendingHostCount ?? 0,
          forkedFromSessionId: session.forkedFromSessionId,
          forkedFromTitle:
            session.forkedFromSessionId !== null
              ? (sessionRowById.get(session.forkedFromSessionId)?.title ??
                null)
              : null,
          pinned: session.pinned,
          archived: session.archivedAt !== null,
          draftText: session.draftText,
          draftTargetIds: parseTargetIds(session.draftTargetIds),
          draftRevision: session.draftRevision ?? 0,
          costBudgetTokens: session.costBudgetTokens ?? null,
          planModeEnabled: session.planModeEnabled ?? false,
          debateEnabled: session.debateEnabled,
          toolsEnabled: session.toolsEnabled,
          templateName: session.templateName,
          usageInputTokens: agg?.usageInputTokens ?? 0,
          usageOutputTokens: agg?.usageOutputTokens ?? 0,
          usageTotalTokens: agg?.usageTotalTokens ?? 0,
        };
      });
      const summaryById = new Map(
        summaries.map((summary) => [summary.id, summary]),
      );

      // 消灭占位名：标题还是「1」「聊天」「新会话」但已有用户消息的
      // 会话，用第一条用户消息补上真实标题（只改占位名，不动用户
      // 手改过的标题）。只对占位名会话逐个查第一条，不扫全表。
      for (const session of sessionRows) {
        if (!isAutoTitle(session.title)) continue;
        const checkedAt = autoTitleCheckedAt.get(session.id) ?? 0;
        if (Date.now() - checkedAt < 5 * 60_000) continue;
        autoTitleCheckedAt.set(session.id, Date.now());
        const firstUsers = await db
          .select({ content: schema.messages.content })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.sessionId, session.id),
              eq(schema.messages.senderType, "user"),
              isNull(schema.messages.supersededAt),
            ),
          )
          .orderBy(asc(schema.messages.id))
          .limit(20);
        const firstUser = firstUsers.find(
          (message) => message.content.trim().length > 0,
        );
        if (!firstUser) continue;
        const generated = titleFromContent(firstUser.content);
        if (!generated || generated === session.title) continue;
        await db
          .update(schema.sessions)
          .set({ title: generated })
          .where(eq(schema.sessions.id, session.id));
        session.title = generated;
        const summary = summaryById.get(session.id);
        if (summary) summary.title = generated;
      }

      const active =
        summaries.find((session) => session.id === args.sessionId) ?? summaries[0];
      if (!active) throw new Error("会话没能加载出来，请刷新再试");
      const PAGE_SIZE = 160;
      const recent = await db
        .select()
        .from(schema.messages)
        .where(
          args.beforeMessageId !== null
            ? and(
                eq(schema.messages.sessionId, active.id),
                lt(schema.messages.id, args.beforeMessageId),
              )
            : eq(schema.messages.sessionId, active.id),
        )
        .orderBy(desc(schema.messages.id))
        .limit(PAGE_SIZE + 1);
      const hasMoreMessages = recent.length > PAGE_SIZE;
      const messages = recent.slice(0, PAGE_SIZE).reverse();
      const pendingApprovals = await db
        .select()
        .from(schema.approvals)
        .where(eq(schema.approvals.status, "pending"))
        .orderBy(desc(schema.approvals.id))
        .limit(100);
      const decidedApprovals = await db
        .select()
        .from(schema.approvals)
        .where(ne(schema.approvals.status, "pending"))
        .orderBy(desc(schema.approvals.id))
        .limit(50);
      const approvalRows = [...pendingApprovals, ...decidedApprovals];
      const [pendingCountRow] = await db.all<{ n: number }>(
        sql`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'`,
      );
      const openTasks = await db
        .select()
        .from(schema.tasks)
        .where(ne(schema.tasks.status, "done"))
        .orderBy(asc(schema.tasks.createdAt), asc(schema.tasks.id))
        .limit(200);
      const doneTasks = await db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.status, "done"))
        .orderBy(desc(schema.tasks.updatedAt), desc(schema.tasks.id))
        .limit(50);
      const taskRows = [...openTasks, ...doneTasks];

      // 右侧面板活动流：跨会话的真实事件（派发 / 回复 / 审批 / 任务），
      // 按时间倒序。标题取内容首行（像原生 Muse 活动列表的任务名），
      // 副标题说明发生了什么。
      const memberById = new Map(members.map((member) => [member.id, member]));
      const sessionTitleById = new Map(
        sessionRows.map((session) => [session.id, session.title]),
      );
      const shortSeat = (member: MemberRow) =>
        member.name === "智谱 GLM"
          ? "GLM"
          : member.name.startsWith("Muse ")
            ? member.name.slice(5)
            : member.name;
      const firstLine = (content: string) => {
        const line =
          content
            .split("\n")
            .map((part) =>
              part
                .replace(/^[#>*\-\s]+/, "")
                .replace(/\*\*/g, "")
                .replace(/`/g, "")
                .trim(),
            )
            .find((part) => part.length > 0) ?? "";
        return line.length > 48 ? `${line.slice(0, 48)}…` : line;
      };
      const activity: z.infer<typeof activitySchema>[] = [];
      const sessionById = new Map(
        sessionRows.map((session) => [session.id, session]),
      );
      const recentActivityMessages = await db
        .select({
          id: schema.messages.id,
          sessionId: schema.messages.sessionId,
          supersededAt: schema.messages.supersededAt,
          memberId: schema.messages.memberId,
          senderName: schema.messages.senderName,
          senderModel: schema.messages.senderModel,
          senderType: schema.messages.senderType,
          content: sql<string>`substr(${schema.messages.content}, 1, 240)`,
          targetMemberIds: schema.messages.targetMemberIds,
          hostStatus: schema.messages.hostStatus,
          roundKind: schema.messages.roundKind,
          createdAt: schema.messages.createdAt,
        })
        .from(schema.messages)
        .orderBy(desc(schema.messages.id))
        .limit(160);
      for (const message of recentActivityMessages) {
        if (message.senderType === "system" || message.supersededAt !== null) continue;
        // 自主讨论的内部派发指令不是用户活动，不进活动流（话题、
        // 插话与成员发言照常入流）。
        if (message.senderType === "user" && message.roundKind === "discussion") continue;
        // 分支时复制过来的历史消息不是新活动，不重复入流（原会话里
        // 已经有一条）；分支之后在新会话里产生的新消息正常入流。
        const ownerSession =
          message.sessionId !== null
            ? sessionById.get(message.sessionId)
            : undefined;
        if (
          ownerSession &&
          ownerSession.forkedFromSessionId !== null &&
          message.createdAt.getTime() <= ownerSession.createdAt.getTime()
        ) {
          continue;
        }
        const sessionTitle =
          message.sessionId !== null
            ? (sessionTitleById.get(message.sessionId) ?? null)
            : null;
        if (message.senderType === "member") {
          const senderMember =
            message.memberId !== null
              ? memberById.get(message.memberId)
              : undefined;
          activity.push({
            id: `msg-${message.id}`,
            kind: "reply",
            title:
              firstLine(message.content) ||
              (senderMember && isImageSeat(senderMember)
                ? `${message.senderName} 生成了一张图片`
                : `${message.senderName} 的回复`),
            subtitle: `${message.senderName} 已回复${
              message.senderModel ? ` · ${message.senderModel}` : ""
            }`,
            memberId: message.memberId,
            sessionId: message.sessionId,
            sessionTitle,
            createdAt: message.createdAt.toISOString(),
          });
        } else {
          const targets = parseTargetIds(message.targetMemberIds)
            .map((id) => memberById.get(id))
            .filter((member): member is MemberRow => Boolean(member));
          const waiting =
            message.hostStatus === "pending" ||
            message.hostStatus === "processing";
          activity.push({
            id: `msg-${message.id}`,
            kind: "dispatch",
            title: firstLine(message.content) || "你发了一条消息",
            subtitle:
              targets.length > 0
                ? `派给 ${targets.map(shortSeat).join("、")}${waiting ? " · 等待回复" : ""}`
                : "你发了一条消息",
            memberId: targets[0]?.id ?? null,
            sessionId: message.sessionId,
            sessionTitle,
            createdAt: message.createdAt.toISOString(),
          });
        }
      }
      for (const row of approvalRows.slice(0, 40)) {
        const member =
          row.memberId !== null ? memberById.get(row.memberId) : undefined;
        const who = member ? shortSeat(member) : "成员";
        activity.push({
          id: `approval-${row.id}`,
          kind: "approval",
          title: row.title,
          subtitle:
            row.status === "pending"
              ? `待审批 · ${who} 申请`
              : `${row.status === "approved" ? "已批准" : "已拒绝"} · ${who} 申请${
                  row.decisionNote ? ` · ${row.decisionNote}` : ""
                }`,
          memberId: row.memberId,
          sessionId: null,
          sessionTitle: null,
          createdAt: (row.decidedAt ?? row.createdAt).toISOString(),
        });
      }
      for (const row of taskRows) {
        const assignee =
          row.assigneeMemberId !== null
            ? memberById.get(row.assigneeMemberId)
            : undefined;
        const statusLabel =
          row.status === "done"
            ? "已完成"
            : row.status === "doing"
              ? "进行中"
              : "待派";
        activity.push({
          id: `task-${row.id}`,
          kind: "task",
          title: row.title,
          subtitle: `任务${statusLabel}${assignee ? ` · ${shortSeat(assignee)}` : ""}${
            row.detail ? ` · ${firstLine(row.detail)}` : ""
          }`,
          memberId: row.assigneeMemberId,
          sessionId: null,
          sessionTitle: null,
          createdAt: row.updatedAt.toISOString(),
        });
      }
      for (const session of sessionRows) {
        if (session.forkedFromSessionId === null) continue;
        const fromTitle =
          sessionTitleById.get(session.forkedFromSessionId) ?? null;
        activity.push({
          id: `fork-${session.id}`,
          kind: "fork",
          title: `分支了会话「${session.title}」`,
          subtitle: fromTitle ? `从「${fromTitle}」分支` : "分支新会话",
          memberId: null,
          sessionId: session.id,
          sessionTitle: session.title,
          createdAt: session.createdAt.toISOString(),
        });
      }
      activity.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const activeSessionRow = sessionRowById.get(active.id);
      // 附件只查当前分页返回的 160 条，不拉会话全部历史的附件。
      const attachmentsByMessage = await loadAttachmentsByMessage(
        ctx,
        messages.map((message) => message.id),
        true,
      );
      // 上下文估算（圆环与上下文面板同一数据源）必须按全量原文
      // 组装：列表扫描的 content 截断到 240 字，拿它
      // 算估算会严重低估，长消息越多差得越离谱，且与发送/预览的
      // 真实组装对不上（2026-12-19 实证：压缩后圆环 9.0k、面板
      // 5.6k、真实组装校准约 14.7k）。估算走 cachedContextInfo：
      // 键覆盖消息/附件聚合与全部组装输入，变化立即失效重算，
      // 稳态轮询不重读全量历史。
      const activeContext = activeSessionRow
        ? await cachedContextInfo(ctx, activeSessionRow, members)
        : null;

      const directRows =
        messages.length > 0
          ? await db
              .select()
              .from(schema.directDispatches)
              .where(
                inArray(
                  schema.directDispatches.userMessageId,
                  messages.map((message) => message.id),
                ),
              )
              .orderBy(asc(schema.directDispatches.id))
          : [];
      const directByMessage = new Map<
        number,
        {
          memberId: number;
          status: DirectDispatchRow["status"];
          error: string | null;
          partialContent: string;
          reasoningContent: string;
          stage: string;
          toolTrace: ToolStep[];
        }[]
      >();
      for (const row of directRows) {
        const list = directByMessage.get(row.userMessageId) ?? [];
        list.push({
          memberId: row.memberId,
          status: row.status,
          error: row.error,
          partialContent:
            row.status === "processing" ? row.partialContent : "",
          reasoningContent:
            row.status === "processing" ? row.reasoningContent : "",
          stage: row.stage,
          toolTrace:
            row.status === "processing" ? parseToolTrace(row.toolTrace) : [],
        });
        directByMessage.set(row.userMessageId, list);
      }

      // Hub 派发状态（每位成员取最新一条）：界面据 failureKind
      // 区分「没发到 Hub」与「已送达但生成失败」，不再一律
      // 写没能发到 Hub 与失败说明打架。
      const hubRows =
        messages.length > 0
          ? await db
              .select()
              .from(schema.hubDispatches)
              .where(
                inArray(
                  schema.hubDispatches.userMessageId,
                  messages.map((message) => message.id),
                ),
              )
              .orderBy(asc(schema.hubDispatches.id))
          : [];
      const hubByMessage = new Map<
        number,
        {
          memberId: number;
          status: HubDispatchRow["status"];
          failureKind: "" | "generation" | "timeout" | "send" | "stopped";
        }[]
      >();
      for (const row of hubRows) {
        const error = row.error ?? "";
        const failureKind =
          row.status !== "failed"
            ? ("" as const)
            : error.startsWith("Hub 回复失败")
              ? ("generation" as const)
              : error.startsWith("超过 15 分钟") ||
                  error.startsWith("表态超时") ||
                  // 发送结果未知可能已送达，不能写「没能发到 Hub」。
                  error.startsWith("Hub 发送结果未知")
                ? ("timeout" as const)
                : error === "已停止等待" ||
                    error === "流水线已停止" ||
                    error === "已编辑重新生成" ||
                    error === "已重新发送"
                  ? ("stopped" as const)
                  : ("send" as const);
        const list = hubByMessage.get(row.userMessageId) ?? [];
        const existingIndex = list.findIndex(
          (entry) => entry.memberId === row.memberId,
        );
        const entry = { memberId: row.memberId, status: row.status, failureKind };
        if (existingIndex >= 0) list[existingIndex] = entry;
        else list.push(entry);
        hubByMessage.set(row.userMessageId, list);
      }

      // 回复耗时拆分：按 (用户消息, 成员) 查派发记录时间。
      const messageCreatedAtById = new Map(
        messages.map((message) => [message.id, message.createdAt.getTime()]),
      );
      const timingByReplyKey = new Map<
        string,
        { dispatchWaitMs: number | null; generationMs: number | null }
      >();
      for (const row of directRows) {
        const userAt = messageCreatedAtById.get(row.userMessageId);
        if (userAt === undefined || !row.startedAt) continue;
        timingByReplyKey.set(`${row.userMessageId}:${row.memberId}`, {
          dispatchWaitMs: Math.max(0, row.startedAt.getTime() - userAt),
          generationMs: null,
        });
      }
      for (const row of hubRows) {
        const userAt = messageCreatedAtById.get(row.userMessageId);
        if (userAt === undefined || !row.sentAt) continue;
        timingByReplyKey.set(`${row.userMessageId}:${row.memberId}`, {
          dispatchWaitMs: Math.max(0, row.sentAt.getTime() - userAt),
          generationMs: null,
        });
      }

      return {
        members: members.filter((member) => !member.hidden).map(toMember),
        sessions: summaries,
        activeSessionId: active.id,
        messages: messages.map((message) => {
          const timing =
            message.senderType === "member" &&
            message.replyToId !== null &&
            message.memberId !== null
              ? timingByReplyKey.get(`${message.replyToId}:${message.memberId}`)
              : undefined;
          const userAt =
            message.replyToId !== null
              ? messageCreatedAtById.get(message.replyToId)
              : undefined;
          return {
          ...toMessage(message),
          dispatchWaitMs: timing?.dispatchWaitMs ?? null,
          generationMs:
            message.durationMs ??
            (timing?.dispatchWaitMs != null && userAt !== undefined
              ? Math.max(
                  0,
                  message.createdAt.getTime() - userAt - timing.dispatchWaitMs,
                )
              : null),
          directTargets: directByMessage.get(message.id) ?? [],
          hubTargets: hubByMessage.get(message.id) ?? [],
          attachments: (attachmentsByMessage.get(message.id) ?? []).map(
            (attachment) => ({ ...attachment, textContent: "" }),
          ),
          };
        }),
        pendingHostCount: active.pendingHostCount,
        totalPendingHostCount: summaries.reduce(
          (sum, session) => sum + session.pendingHostCount,
          0,
        ),
        pendingImageRegenCount: await (async () => {
          const rows = await db
            .select({ id: schema.imageRegenJobs.id })
            .from(schema.imageRegenJobs)
            .where(
              inArray(schema.imageRegenJobs.status, ["pending", "processing"]),
            );
          return rows.length;
        })(),
        hubFollowUpActiveCount: await (async () => {
          const rows = await db
            .select({ id: schema.hubDispatches.id })
            .from(schema.hubDispatches)
            .where(
              and(
                eq(schema.hubDispatches.status, "done"),
                isNull(schema.hubDispatches.followUpClosedAt),
                gt(
                  schema.hubDispatches.lastReplyAt,
                  new Date(Date.now() - 30 * 60_000),
                ),
              ),
            )
            .limit(60);
          return rows.length;
        })(),
        approvals: approvalRows.map((row) => toApproval(row, members)),
        pendingApprovalCount: pendingCountRow?.n ?? pendingApprovals.length,
        tasks: taskRows.map((row) => toTask(row, members)),
        activity: activity.slice(0, 50),
        hub: await hubStatus(ctx),
        sessionModelSelections: parseTargetModels(
          sessionRowById.get(active.id)?.modelSelections ??
            "{}",
        ),
        context: activeContext ?? {
              sessionId: active.id,
              contextScope: "full" as const,
              pinnedContext: "",
              contextSummary: "",
              summaryUpToMessageId: null,
              summaryUpdatedAt: null,
              summaryStatus: "none" as const,
              warnTokens: 60000,
              compactTokens: 100000,
              messageCount: 0,
              historyEstimatedTokens: 0,
              assembledEstimatedTokens: 0,
              assembledMessageCount: 0,
              summaryEstimatedTokens: 0,
              pinnedEstimatedTokens: 0,
              level: "ok" as const,
              needsCompaction: false,
              globalContext: "",
              globalEstimatedTokens: 0,
              recallMessageIds: [],
              summaryVersion: 0,
              calibrationFactor: 1,
              calibrationSamples: 0,
              calibratedAssembledTokens: 0,
              minWindowTokens: null,
              minWindowLabel: "",
              assembledOriginalTokens: 0,
              assembledIndexTokens: 0,
              assembledRecallTokens: 0,
              assembledAttachmentTokens: 0,
              assembledAttachmentCount: 0,
              assembledIdentityTokens: 0,
              assemblyMode: "ledger" as const,
              ledgerOmittedCount: 0,
            },
        hasMoreMessages,
        oldestMessageId: messages[0]?.id ?? null,
        globalContext: await (async () => {
          const [row] = await db
            .select()
            .from(schema.globalContext)
            .where(eq(schema.globalContext.id, 1))
            .limit(1);
          return {
            text: row?.text ?? "",
            updatedAt:
              row && row.updatedAt.getTime() > 0
                ? row.updatedAt.toISOString()
                : null,
          };
        })(),
        skills: (await loadSkills(ctx)).map(toSkill),
        toolConfig: await toolConfigStatus(ctx),
        queuedSends: (
          await db
            .select()
            .from(schema.queuedSends)
            .where(
              inArray(schema.queuedSends.status, [
                "pending",
                "sending",
                "failed",
              ]),
            )
            .orderBy(asc(schema.queuedSends.id))
            .limit(50)
        ).map((row) => ({
          id: row.id,
          sessionId: row.sessionId,
          content: row.content,
          targetMemberIds: parseTargetIds(row.targetMemberIds),
          quotes: parseQuotesJson(row.quotesJson),
          status: row.status as "pending" | "sending" | "failed",
          error: row.error,
          createdAt: row.createdAt.toISOString(),
        })),
        chains: await (async () => {
          const chainRows = await db
            .select()
            .from(schema.chainRuns)
            .where(eq(schema.chainRuns.sessionId, active.id))
            .orderBy(desc(schema.chainRuns.id))
            .limit(10);
          if (chainRows.length === 0) return [];
          const stepRows = await db
            .select()
            .from(schema.chainSteps)
            .where(
              inArray(
                schema.chainSteps.chainId,
                chainRows.map((row) => row.id),
              ),
            )
            .orderBy(asc(schema.chainSteps.stepIndex));
          return chainRows.map((chain) => ({
            id: chain.id,
            sessionId: chain.sessionId,
            status: chain.status,
            currentStep: chain.currentStep,
            totalSteps: chain.totalSteps,
            originalContent: chain.originalContent,
            steps: stepRows
              .filter((step) => step.chainId === chain.id)
              .map((step) => ({
                stepIndex: step.stepIndex,
                memberId: step.memberId,
                instruction: step.instruction,
                status: step.status,
                userMessageId: step.userMessageId,
                replyMessageId: step.replyMessageId,
                error: step.error,
              })),
            createdAt: chain.createdAt.toISOString(),
          }));
        })(),
        discussions: await (async () => {
          const runRows = await db
            .select()
            .from(schema.discussionRuns)
            .where(eq(schema.discussionRuns.sessionId, active.id))
            .orderBy(desc(schema.discussionRuns.id))
            .limit(5);
          if (runRows.length === 0) return [];
          const turnRows = await db
            .select()
            .from(schema.discussionTurns)
            .where(
              inArray(
                schema.discussionTurns.discussionId,
                runRows.map((row) => row.id),
              ),
            )
            .orderBy(asc(schema.discussionTurns.id));
          return runRows.map((run) => ({
            id: run.id,
            sessionId: run.sessionId,
            topic: run.topic,
            status: run.status,
            phase: run.phase,
            currentRound: run.currentRound,
            totalRounds: run.totalRounds,
            memberIds: parseTargetIds(run.memberIds),
            roles: parseDiscussionRoles(run.roles),
            focusQuestion: run.focusQuestion,
            endReason: run.endReason,
            tokenBudget: run.tokenBudget,
            tokensUsed: run.tokensUsed,
            tokensEstimated: run.tokensEstimated,
            estimatedTokens: run.estimatedTokens,
            deadlineAt: run.deadlineAt ? run.deadlineAt.toISOString() : null,
            summaryMessageId: run.summaryMessageId,
            turns: turnRows
              .filter((turn) => turn.discussionId === run.id)
              .map((turn) => ({
                kind: turn.kind,
                round: turn.round,
                memberId: turn.memberId,
                role: turn.role,
                status: turn.status,
                userMessageId: turn.userMessageId,
                replyMessageId: turn.replyMessageId,
                vote: turn.vote,
                error: turn.error,
              })),
            createdAt: run.createdAt.toISOString(),
          }));
        })(),
        executions: await (async () => {
          const rows = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.sessionId, active.id)).orderBy(desc(schema.messageExecutions.id)).limit(80);
          return rows.reverse().map((row) => toExecution(row, members));
        })(),
        plans: await (async () => {
          const rows = await db.select().from(schema.planRuns).where(eq(schema.planRuns.sessionId, active.id)).orderBy(desc(schema.planRuns.id)).limit(10);
          if (rows.length === 0) return [];
          const steps = await db.select().from(schema.planSteps).where(inArray(schema.planSteps.planId, rows.map((r)=>r.id)));
          return rows.map((row) => toPlan(row, steps, members));
        })(),
        checkpoints: (await db.select().from(schema.checkpoints).where(eq(schema.checkpoints.sessionId, active.id)).orderBy(desc(schema.checkpoints.id)).limit(30)).map(toCheckpoint),
        timeline: await (async () => {
          const items: z.infer<typeof timelineSchema>[] = [];
          const execRows = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.sessionId, active.id)).orderBy(desc(schema.messageExecutions.id)).limit(40);
          for (const row of execRows) {
            const member = members.find((m)=>m.id===row.memberId);
            items.push({ id: `exec:${row.id}`, kind: "execution", title: `${member ? vendorName(member) : "成员"} · 第 ${row.attempt} 次尝试`, subtitle: row.error ?? (row.status === "processing" ? "上游已开始，仍可能计费；停止只停后续等待" : row.route), status: row.status, memberId: row.memberId, messageId: row.userMessageId, sessionId: active.id, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), reservedTokens: row.reservedTokens, actualTokens: row.actualTotalTokens });
          }
          const planRows = await db.select().from(schema.planRuns).where(eq(schema.planRuns.sessionId, active.id)).orderBy(desc(schema.planRuns.id)).limit(5);
          for (const row of planRows) items.push({ id: `plan:${row.id}`, kind: "plan", title: `计划：${row.title}`, subtitle: row.goal, status: row.status, memberId: null, messageId: null, sessionId: active.id, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), reservedTokens: row.reservedTokens, actualTokens: row.actualTokens });
          const cpRows = await db.select().from(schema.checkpoints).where(eq(schema.checkpoints.sessionId, active.id)).orderBy(desc(schema.checkpoints.id)).limit(10);
          for (const row of cpRows) items.push({ id: `checkpoint:${row.id}`, kind: "checkpoint", title: `检查点：${row.title}`, subtitle: row.note, status: "done", memberId: null, messageId: row.messageId, sessionId: active.id, createdAt: row.createdAt.toISOString(), updatedAt: row.createdAt.toISOString(), reservedTokens: 0, actualTokens: null });
          const queuedRows = await db.select().from(schema.queuedSends).where(and(eq(schema.queuedSends.sessionId, active.id), inArray(schema.queuedSends.status, ["pending","sending","failed"]))).orderBy(desc(schema.queuedSends.id)).limit(10);
          for (const row of queuedRows) items.push({ id: `queued:${row.id}`, kind: "queued", title: "排队发送", subtitle: row.content.slice(0, 80), status: row.status, memberId: null, messageId: row.sentMessageId, sessionId: active.id, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), reservedTokens: 0, actualTokens: null });
          // 全局待审批没有 sessionId：只在默认/首个会话时间线展示，
          // 避免每个会话都出现同一批（审批页签仍全局可见）。
          const firstSessionId = sessionRowById.size > 0 ? Math.min(...sessionRowById.keys()) : active.id;
          const pendingApprovalsForTimeline = active.id === firstSessionId ? approvalRows.filter((row)=>row.status==="pending").slice(0,10) : [];
          for (const row of pendingApprovalsForTimeline) items.push({ id: `approval:${row.id}`, kind: "approval", title: `等审批：${row.title}`, subtitle: row.detail.slice(0,80), status: "awaiting_approval", memberId: row.memberId, messageId: null, sessionId: active.id, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), reservedTokens: 0, actualTokens: null });
          return items.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0, 60);
        })(),
        cost: await (async () => {
          const activeExecs = await db.select().from(schema.messageExecutions).where(and(eq(schema.messageExecutions.sessionId, active.id), inArray(schema.messageExecutions.status, ["pending","processing"])));
          return { budgetTokens: active.costBudgetTokens ?? null, usedTokens: active.usageTotalTokens ?? 0,
            reservedTokens: activeExecs.reduce((sum,row)=>sum+row.reservedTokens,0),
            estimatedNextTokens: activeExecs.reduce((sum,row)=>sum+row.estimatedInputTokens,0),
            planModeEnabled: active.planModeEnabled ?? false };
        })(),
      };
    },
  }),

  createSession: defineAction({
    description:
      "新建一个会话：可填标题，不填自动命名为「新会话」加序号；成员名单全局共享，新会话有自己独立的消息记录。",
    request: z.object({
      title: z.string().trim().max(60).default(""),
    }),
    response: z.object({ session: sessionSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const existing = await db
        .select({ title: schema.sessions.title })
        .from(schema.sessions);
      const title = args.title || nextAutoTitle(existing.map((row) => row.title));
      const [created] = await db
        .insert(schema.sessions)
        .values({ title })
        .returning();
      if (!created) throw new Error("会话没能创建，请再试一次");
      ctx.invalidateQueries();
      return {
        session: {
          id: created.id,
          title: created.title,
          directMemberId: created.directMemberId,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
          lastMessagePreview: "",
          lastMessageAt: null,
          messageCount: 0,
          pendingHostCount: 0,
          forkedFromSessionId: null,
          forkedFromTitle: null,
          pinned: false,
          archived: false,
          draftText: "",
          draftTargetIds: [],
          draftRevision: 0,
          costBudgetTokens: null,
          planModeEnabled: false,
          debateEnabled: false,
          toolsEnabled: false,
          templateName: "",
          usageInputTokens: 0,
          usageOutputTokens: 0,
          usageTotalTokens: 0,
        },
      };
    },
  }),

  renameSession: defineAction({
    description: "重命名一个会话。",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1, "会话标题不能为空").max(60),
    }),
    response: z.object({ id: z.number(), title: z.string() }),
    async handler(ctx, args) {
      await loadSession(ctx, args.id);
      await ctx
        .db<typeof schema>()
        .update(schema.sessions)
        .set({ title: args.title, updatedAt: new Date() })
        .where(eq(schema.sessions.id, args.id));
      ctx.invalidateQueries();
      return { id: args.id, title: args.title };
    },
  }),

  deleteSession: defineAction({
    description:
      "删除一个会话及其全部消息（成员名单不受影响）；删掉最后一个会话时自动新建一个空会话。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), activeSessionId: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; activeSessionId: number }> {
      const db = ctx.db<typeof schema>();
      await loadSession(ctx, args.id);
      await sessionCleanupBatch(ctx, args.id, "delete");
      const remaining = await db
        .select()
        .from(schema.sessions)
        .orderBy(desc(schema.sessions.updatedAt), desc(schema.sessions.id));
      let activeSessionId = remaining[0]?.id;
      if (activeSessionId === undefined) {
        const [created] = await db
          .insert(schema.sessions)
          .values({ title: "新会话" })
          .returning();
        if (!created) throw new Error("会话已删除，但新会话没能创建");
        activeSessionId = created.id;
      }
      ctx.invalidateQueries();
      return { ok: true, activeSessionId };
    },
  }),

  sendMessage: defineAction({
    description:
      "用户在某个会话里发一条消息（sessionId 指定会话）：@成员（可用账号名，如 @liangzaizhenshuai；@Muse 只指总管；@GLM/@智谱GLM 叫智谱 GLM、@OpenAI 叫 OpenAI 文本座位、@Gemini 叫 Gemini 文本座位、@OpenAI生图/@Gemini生图 叫对应生图座位，均用当前所选模型，@GLM-5.3/@GPT-6.3-Astra/@gpt-image-2.6-flare/@gemini-nano-banana-3 这类带模型名的写法按该模型调用这一次）优先于回复者选择面板的点选，可多选，都没选时默认由 Muse 总管接，1v1 会话默认叫该成员。可选模型的成员（GLM、DeepSeek、OpenAI、Gemini 及两个生图座位）当次所选模型会记进消息快照，待处理队列里该成员 modelName 即为所选模型。叫到总管、执行号或已接入的外部模型时消息进入待处理队列：执行号经 Muse Hub 直达，已填 API Key 的外部座位由空间后端直连并行调用（思考开、推理默认 high，谁先回谁先显示），没填 Key 的外部座位由总管调用其真实 API 中转写回并标注实际模型，生图座位同理直连或中转生成图片后以该成员身份发回会话（用户带的图片附件是图生图/改图参考）；直连失败会如实提示并可一键改走总管中转重试；待接入成员只留系统提示，不伪造回复。调用外部模型时按会话上下文设置（范围/置顶/压缩摘要）组装上下文并存快照供发送预览，超压缩阈值自动请求总管生成摘要。可带多引用回复（quotes 数组上限 8 条/段，quoteMessageId + quoteExcerpt 为单引用兼容）：全部引用关系持久化、新消息顶部逐个显示引用块可跳回原消息，全部引用原文与图片标明出处进外部 API 上下文与发送预览，Hub 直发也带全部引用块。自动命名的会话会用第一条用户消息生成标题。链式流水线（接力）按 @ 位置判定：连续 @（@Gemini @GLM 你们怎么看，中间只有分隔无指令）= 并行同时叫到；@ 之间隔着实质指令（@Gemini 写提示词，@执行一号 去生成）= 按 @ 出现顺序自动接力执行（最多 6 步），不再要求然后/按提示词等先后依赖词；混合式「@A @B 做X，@C 做Y」= 第一步 A、B 并行、都完成后 C 接力；箭头语法「@Gemini 写提示词 → @Muse 二号 出图」保留。上一步全部成员的回复全文与图片附件自动作为下一步输入并标注出处，每步只派给该步指定的成员（上一步回复里写的 @某某 不会额外叫人），会话里不显示中间步骤卡，只依次呈现原命令与各成员回复（回复旁 x/y 小徽标，中间步骤发送预览从原命令处进入，全文仍传送给成员），某步失败停链可从该步重试（只重试失败成员）；总管不参与编排。chainMode 可手动纠正判定：relay 强制每个 @ 按序接力、parallel 强制并行、auto（默认）按 @ 位置自动识别。普通消息行为不变。技能包：skillId 手动指定（/skill）或 skillAuto（默认开）按触发词自动匹配，指令注入外部文本座位 system 并记进消息与发送快照（内置生图提示词/代码审查/深度研究/中文润色/数据分析，指挥台可增删改）；Muse 座位自带技能、生图座位不加载；接力时每步按该步指令匹配。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      sessionId: z.number().int().positive(),
      content: z.string().trim().max(4000).default(""),
      targetMemberIds: z.array(z.number().int().positive()).max(20).default([]),
      attachmentIds: z
        .array(z.number().int().positive())
        .max(MAX_ATTACHMENTS_PER_MESSAGE)
        .default([]),
      // 引用回复：被引用消息 id + 摘录（选中文字时传选区原文，
      // 整条引用时可留空由服务端取原文摘录）。
      quoteMessageId: z.number().int().positive().nullable().default(null),
      quoteExcerpt: z.string().trim().max(1000).default(""),
      // 多引用（上限 8 条/段）：传了以它为准，单引用字段作兼容。
      quotes: z.array(quoteRefSchema).max(MAX_QUOTES).default([]),
      roundKind: z
        .enum(["", "review", "synthesis", "steer", "template"])
        .default(""),
      // 接力判定：auto 自动识别；relay/parallel 为用户在预览处
      // 手动纠正（改为接力/改为并行），以用户选择为准。
      chainMode: z.enum(["auto", "relay", "parallel"]).default("auto"),
      // 技能包：skillId 为 /skill 手动指定；skillAuto=false 为
      // 用户在预览处关掉自动匹配。都不传则按触发词自动匹配。
      skillId: z.number().int().positive().nullable().default(null),
      skillAuto: z.boolean().default(true),
      clientRequestKey: z.string().trim().max(120).default(""),
      costConfirmed: z.boolean().default(false),
      budgetTokens: z.number().int().min(0).nullable().default(null),
    }),
    response: z.object({
      messageId: z.number(),
      sessionId: z.number(),
      targetMemberIds: z.array(z.number()),
      hostStatus: hostStatusSchema.nullable(),
    }),
    async handler(ctx, args) {
      return performSend(ctx, args);
    }
  }),

  retryHostRequest: defineAction({
    description:
      "重试一条还在队列里的用户消息：默认按原路线重试（Muse 座位 Hub 直发、已填 Key 的外部座位后端直连并行调用、没填 Key 的提醒总管中转）；viaManager=true 时把还没回复的外部座位改走总管中转（直连失败后的一键兜底），总管并行调用 API 写回。已回复的座位不会重复调用。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      messageId: z.number().int().positive(),
      viaManager: z.boolean().default(false),
    }),
    response: z.object({ hostStatus: hostStatusSchema }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      return redispatchMessage(ctx, {
        messageId: args.messageId,
        viaManager: args.viaManager,
      });
    },
  }),

  editMessage: defineAction({
    description:
      "像 Codex 一样编辑一条已发送的用户消息并从这里重新生成：旧内容存入编辑历史，该消息之后的旧回复标记为旧版本（保留可查看、不进新上下文），按原回复者（或 targetMemberIds 指定的新回复者）重新派发——Hub 成员重新直发、直连座位重新直连、中转座位重新排队。摘要若覆盖到这条消息会清除重算。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      messageId: z.number().int().positive(),
      content: z.string().trim().min(1, "编辑后的内容不能为空").max(4000),
      targetMemberIds: z.array(z.number().int().positive()).max(20).optional(),
    }),
    response: z.object({ ok: z.literal(true), hostStatus: hostStatusSchema.nullable() }),
    async handler(ctx, args): Promise<{ ok: true; hostStatus: "pending" | "processing" | "failed" | "replied" | "cancelled" | null }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [message] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!message || message.senderType !== "user" || message.sessionId === null) {
        throw new Error("只能编辑自己已发送的消息");
      }
      if (message.supersededAt !== null) {
        throw new Error("这条是旧版本，不能再编辑");
      }
      const session = await loadSession(ctx, message.sessionId);
      const members = await loadMembers(ctx);
      // 编辑后重解析 @ 提及与 @模型钉选（与新发送同一规则，
      // 含停用模型不可调）；没 @ 时用传入/原回复者，停用座位
      // 不重派。模型选择尊重会话选择，不只看全局默认。
      // 流水线步骤消息例外：正文嵌着上一步成员回复全文，里面
      // 的 @ 不是用户调用，编辑重派只认传入/原回复者，不解析。
      const mentioned =
        message.roundKind === "chain"
          ? []
          : mentionedTargets(args.content, members);
      const editModelOverrides = new Map<number, string>();
      for (const entry of mentioned) {
        if (entry.modelOverride) {
          editModelOverrides.set(entry.member.id, entry.modelOverride);
        }
      }
      const targetIds =
        mentioned.length > 0
          ? mentioned.map((entry) => entry.member.id)
          : (args.targetMemberIds ?? parseTargetIds(message.targetMemberIds));
      const targets: MemberRow[] = [];
      for (const id of targetIds) {
        const resolved = resolveMember(members, id);
        if (
          resolved &&
          resolved.enabled &&
          isReachableSeat(resolved) &&
          !targets.some((target) => target.id === resolved.id)
        ) {
          targets.push(resolved);
        }
      }
      const now = new Date();
      await cancelExecutions(ctx, message, null, "superseded", "问题已编辑，旧修订执行作废");
      // 只把这条问题自己的旧回复（及派发提示）标旧版本；后续
      // 用户问题和他们的回复不受影响，不再整段藏掉。
      await db
        .update(schema.messages)
        .set({ supersededAt: now })
        .where(
          and(
            eq(schema.messages.sessionId, session.id),
            gt(schema.messages.id, message.id),
            eq(schema.messages.replyToId, message.id),
            isNull(schema.messages.supersededAt),
          ),
        );
      // Cancel in-flight dispatches for the old version.
      await db
        .update(schema.directDispatches)
        .set({ status: "cancelled", error: "已编辑重新生成", updatedAt: now })
        .where(
          and(
            eq(schema.directDispatches.userMessageId, message.id),
            inArray(schema.directDispatches.status, ["pending", "processing"]),
          ),
        );
      await db
        .update(schema.hubDispatches)
        .set({ status: "cancelled", error: "已编辑重新生成", updatedAt: now })
        .where(
          and(
            eq(schema.hubDispatches.userMessageId, message.id),
            inArray(schema.hubDispatches.status, ["pending", "processing"]),
          // 已被同步认领绑定回复的行不取消：回复正在入库，
          // 取消会丢回复且认领 id 堵住其他派发。
          isNull(schema.hubDispatches.hubReplyMessageId),
          ),
        );
      const history = parseEditHistory(message.editHistory);
      if (message.content !== args.content) {
        history.push({ content: message.content, editedAt: now.toISOString() });
      }
      const targetModels: Record<string, string> = {};
      const editSessionSelections = parseTargetModels(session.modelSelections);
      for (const member of targets) {
        if (parseModelOptions(member).length === 0) continue;
        const sessionChoice = editSessionSelections[String(member.id)];
        const model =
          editModelOverrides.get(member.id) ??
          (sessionChoice &&
          parseModelOptions(member).some(
            (option) => option.enabled && option.modelName === sessionChoice,
          )
            ? sessionChoice
            : selectedModelOf(member));
        if (model) targetModels[String(member.id)] = model;
      }
      await db
        .update(schema.messages)
        .set({
          content: args.content,
          editHistory: JSON.stringify(history),
          targetMemberIds: JSON.stringify(targets.map((member) => member.id)),
          targetModels: JSON.stringify(targetModels),
          hostStatus: targets.length > 0 ? "pending" : null,
          revision: (message.revision ?? 1) + 1,
        })
        .where(eq(schema.messages.id, message.id));
      // Summary covering the edited point is stale: clear it so usage
      // and assembly recompute from originals.
      if (
        session.summaryUpToMessageId !== null &&
        session.summaryUpToMessageId >= message.id
      ) {
        await db
          .update(schema.sessions)
          .set({
            contextSummary: "",
            summaryUpToMessageId: null,
            summaryUpdatedAt: null,
            summaryStatus: "none",
            summaryRequestedUpToMessageId: null,
            summaryRequestedAt: null,
            summaryRequestId: null,
            summarySourceRevision: (session.summarySourceRevision ?? 0) + 1,
          })
          .where(eq(schema.sessions.id, session.id));
      }
      await touchSession(ctx, session.id);
      if (targets.length === 0) {
        ctx.invalidateQueries();
        return { ok: true, hostStatus: null };
      }
      // Refresh the context snapshot for the edited question so direct
      // calls and previews use the new assembly.
      const freshSession = await loadSession(ctx, session.id);
      const sessionHistory = (await loadSessionHistory(ctx, session.id)).filter(
        (row) => row.id < message.id,
      );
      const messageAttachments =
        (await loadAttachmentsByMessage(ctx, [message.id], true)).get(message.id) ?? [];
      const editGlobalContext = await loadGlobalContext(ctx);
      // 技能沿用：原消息手动/自动加载的技能还在且启用就继续用；
      // 已删/停用则按编辑后内容重新自动匹配。
      const editSkill = targets.some(
        (member) => isExternalConnected(member) && !isImageSeat(member),
      )
        ? resolveSkill(await loadSkills(ctx), {
            skillId: message.skillId,
            matchText: args.content,
          })
        : null;
      const editHubLevels = await hubDispatchLevels(
        ctx,
        targets.filter(isClaudeSeat).map((member) => member.id),
      );
      const { plans: editHubPlans, levels: editEffectiveLevels } =
        await hubDispatchPlans(
          ctx,
          freshSession,
          targets.filter(isClaudeSeat).map((member) => member.id),
          {
            globalContext: editGlobalContext,
            currentMessageId: message.id,
            levels: editHubLevels,
          },
        );
      const editLedgerAssembly =
        (await loadContextAssemblyMode(ctx)) === "ledger";
      const editIdentityForce = await identityDocForceIds(
        ctx,
        freshSession.id,
        targets.filter(isClaudeSeat),
        members,
      );
      let assemblies = targets.map((member) =>
        isClaudeSeat(member)
          ? assembleHubContext(freshSession, sessionHistory, {
              level: editEffectiveLevels.get(member.id) ?? 0,
              hubPlan: editHubPlans.get(member.id),
              identityDocForce: editIdentityForce.has(member.id),
              globalContext: editGlobalContext,
              roster: members,
              targetMember: member,
              currentContent: args.content,
              currentSenderName: message.senderName,
              currentAttachments: messageAttachments,
              currentQuotes: quotesOfRow(message),
              mentionText: `@${member.accountName ?? member.name}`,
            })
          : assembleContext(freshSession, sessionHistory, {
              scope: freshSession.contextScope,
              targetMemberId: member.id,
              targetMemberName: vendorName(member),
              currentContent: args.content,
              currentSenderName: message.senderName,
              currentAttachments: messageAttachments,
              vision: visionSupportOf(member),
              globalContext: editGlobalContext,
              windowTokens: contextWindowOf(member),
              calibrationFactor: member.usageCalibration,
              identity: isImageSeat(member)
                ? undefined
                : identityInjection(member, members, {
                    modelName:
                      targetModels[String(member.id)] ??
                      selectedModelOf(member),
                    sessionTitle: freshSession.title,
                    direct: freshSession.directMemberId === member.id,
                  }),
              skill: isImageSeat(member) ? null : editSkill,
              ledger: editLedgerAssembly,
              currentQuotes: quotesOfRow(message),
            }),
      );
      assemblies = assemblies.map((entry, index) => {
        const member = targets[index];
        return member && isImageSeat(member)
          ? imageSeatAssembly(
              entry,
              sessionHistory,
              args.content,
              message.quoteExcerpt ?? "",
              message.quoteMessageId ?? null,
              quotesOfRow(message),
            )
          : entry;
      });
      await db
        .update(schema.messages)
        .set({
          contextScope: freshSession.contextScope,
          contextSnapshot: JSON.stringify(assemblies),
          contextEstimatedTokens: Math.max(
            ...assemblies.map((entry) => entry.estimatedTokens),
          ),
          skillId: editSkill?.id ?? null,
          skillName: editSkill?.name ?? "",
        })
        .where(eq(schema.messages.id, message.id));
      await recordContextLedgerShadow(ctx, {
        session: freshSession,
        userMessageId: message.id,
        history: sessionHistory,
        members: targets,
        assemblies,
        modelOf: (member) => selectedModelOf(member),
      });
      const result = await redispatchMessage(ctx, {
        messageId: message.id,
        force: true,
      });
      ctx.invalidateQueries();
      return { ok: true, hostStatus: result.hostStatus };
    },
  }),

  forkSession: defineAction({
    description:
      "从一条消息处分支（fork）出新会话：复制到该消息为止的全部上下文（消息、引用、附件、置顶、摘要、模型选择、发送范围），标题带分支标记，之后两个会话独立演进。upToMessageId 不传则分支整个会话。",
    request: z.object({
      sessionId: z.number().int().positive(),
      upToMessageId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ sessionId: z.number(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const source = await loadSession(ctx, args.sessionId);
      const rows = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.sessionId, source.id))
        .orderBy(asc(schema.messages.id));
      const copied =
        args.upToMessageId === null
          ? rows
          : rows.filter((row) => row.id <= (args.upToMessageId as number));
      if (
        args.upToMessageId !== null &&
        !rows.some((row) => row.id === args.upToMessageId)
      ) {
        throw new Error("要分支的那条消息不在这个会话里");
      }
      const lastCopiedId = copied[copied.length - 1]?.id ?? null;
      const summaryValid =
        source.summaryUpToMessageId !== null &&
        lastCopiedId !== null &&
        source.summaryUpToMessageId <= lastCopiedId;
      const title = `${source.title} · 分支`;
      const [created] = await db
        .insert(schema.sessions)
        .values({
          title,
          directMemberId: null, // 分支是独立会话：复制 directMemberId 会撞 sessions_direct_member_unique；原成员作默认回复者继承（见 draftTargetIds）
          forkedFromSessionId: source.id,
          forkedFromMessageId: args.upToMessageId,
          modelSelections: source.modelSelections,
          pinnedContext: source.pinnedContext,
          // 摘要先不写：覆盖点是原会话消息 id，复制完成重映射后
          // 才写入，中途失败不会指向其他会话的消息。
          contextSummary: "",
          summaryUpToMessageId: null,
          summaryUpdatedAt: null,
          summaryStatus: "none",
          contextScope: source.contextScope,
          contextWarnTokens: source.contextWarnTokens,
          contextCompactTokens: source.contextCompactTokens,
          toolsEnabled: source.toolsEnabled,
          debateEnabled: source.debateEnabled,
          costBudgetTokens: source.costBudgetTokens,
          planModeEnabled: source.planModeEnabled,
          draftTargetIds:
            source.directMemberId !== null
              ? JSON.stringify([source.directMemberId])
              : source.draftTargetIds,
        })
        .returning();
      if (!created) throw new Error("分支会话没能创建");
      try {
      // Summary coverage point must remap to the copied message id.
      const idMap = new Map<number, number>();
      for (const row of copied) {
        const [inserted] = await db
          .insert(schema.messages)
          .values({
            sessionId: created.id,
            senderType: row.senderType,
            memberId: row.memberId,
            senderName: row.senderName,
            senderModel: row.senderModel,
            content: row.content,
            targetMemberIds: row.targetMemberIds,
            targetModels: row.targetModels,
            hostStatus:
              row.hostStatus === "pending" || row.hostStatus === "processing"
                ? "replied"
                : row.hostStatus,
            replyToId: row.replyToId !== null ? (idMap.get(row.replyToId) ?? null) : null,
            quoteMessageId:
              row.quoteMessageId !== null ? (idMap.get(row.quoteMessageId) ?? null) : null,
            quoteSenderName: row.quoteSenderName,
            quoteExcerpt: row.quoteExcerpt,
            quotesJson: JSON.stringify(
              quotesOfRow(row).map((quote) => ({
                ...quote,
                messageId: idMap.get(quote.messageId) ?? quote.messageId,
              })),
            ),
            contextScope: row.contextScope,
            contextSnapshot: row.contextSnapshot,
            contextEstimatedTokens: row.contextEstimatedTokens,
            supersededAt: row.supersededAt,
            editHistory: row.editHistory,
            toolsEnabled: row.toolsEnabled,
            toolTrace: row.toolTrace,
            skillId: row.skillId,
            skillName: row.skillName,
            // 用量不复制：分支不是新调用，复制会让统计双计。
            usageInputTokens: null,
            usageOutputTokens: null,
            usageTotalTokens: null,
            durationMs: row.durationMs,
            route: row.route,
            roundKind: row.roundKind,
            pickedAt: row.pickedAt,
            isPartial: row.isPartial,
            reasoningText: row.reasoningText,
            createdAt: row.createdAt,
          })
          .returning({ id: schema.messages.id });
        if (inserted) idMap.set(row.id, inserted.id);
      }
      if (summaryValid && source.summaryUpToMessageId !== null) {
        const remapped = idMap.get(source.summaryUpToMessageId);
        await db
          .update(schema.sessions)
          .set({
            contextSummary: remapped ? source.contextSummary : "",
            summaryUpToMessageId: remapped ?? null,
            summaryUpdatedAt: remapped ? source.summaryUpdatedAt : null,
            summaryStatus: remapped ? source.summaryStatus : "none",
          })
          .where(eq(schema.sessions.id, created.id));
        if (remapped && source.contextSummary.trim()) {
          await recordSummaryVersion(ctx, {
            sessionId: created.id,
            summary: source.contextSummary,
            upToMessageId: remapped,
            source: "fork",
          }).catch(() => 0);
        }
      }
      // Attachments: copy rows sharing the same blob bytes (deletion
      // guards shared keys), bound to the copied messages.
      if (copied.length > 0) {
        // 分块查附件，避免超长会话 inArray 撞绑定参数上限。
        const attachmentRows: (typeof schema.attachments.$inferSelect)[] = [];
        const copiedIds = copied.map((row) => row.id);
        for (let i = 0; i < copiedIds.length; i += 400) {
          attachmentRows.push(
            ...(await db
              .select()
              .from(schema.attachments)
              .where(
                inArray(
                  schema.attachments.messageId,
                  copiedIds.slice(i, i + 400),
                ),
              )),
          );
        }
        for (const attachment of attachmentRows) {
          const newMessageId =
            attachment.messageId !== null ? idMap.get(attachment.messageId) : undefined;
          if (newMessageId === undefined) continue;
          await db.insert(schema.attachments).values({
            messageId: newMessageId,
            sessionId: created.id,
            blobKey: attachment.blobKey,
            posterBlobKey: attachment.posterBlobKey,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            kind: attachment.kind,
            textContent: attachment.textContent,
            origin: attachment.origin,
            createdAt: attachment.createdAt,
          });
        }
      }
      } catch (error) {
        // 复制中途失败：清掉半成品分支（附件行/消息/会话），
        // 不留指向原会话的残缺副本。
        console.error("[roundtable] 分支会话复制失败，清理半成品", error);
        await db
          .delete(schema.attachments)
          .where(eq(schema.attachments.sessionId, created.id))
          .catch(backgroundError("分支清理附件", undefined));
        await db
          .delete(schema.messages)
          .where(eq(schema.messages.sessionId, created.id))
          .catch(backgroundError("分支清理消息", undefined));
        await db
          .delete(schema.sessions)
          .where(eq(schema.sessions.id, created.id))
          .catch(backgroundError("分支清理会话", undefined));
        throw error;
      }
      await touchSession(ctx, created.id);
      ctx.invalidateQueries();
      return { sessionId: created.id, title };
    },
  }),

  regenerateReply: defineAction({
    description:
      "重新生成一位成员的回复：旧回复标记为旧版本保留查看，按原问题只重新派发给这位成员（Hub 直发/直连/中转按其路线），其他成员的回复不受影响。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({ messageId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), hostStatus: hostStatusSchema }),
    async handler(ctx, args): Promise<{ ok: true; hostStatus: "pending" | "failed" | "replied" }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [reply] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (
        !reply ||
        reply.senderType !== "member" ||
        reply.memberId === null ||
        reply.replyToId === null
      ) {
        throw new Error("只能重新生成成员的回复");
      }
      if (reply.supersededAt !== null) {
        throw new Error("这条是已作废的旧版本回复，不能再重新生成；请对当前版本操作");
      }
      const members = await loadMembers(ctx);
      const seat = resolveMember(members, reply.memberId);
      if (!seat || !seat.enabled || !isReachableSeat(seat)) {
        throw new Error("这位成员已停用或未接入，不能重新生成；旧回复保留不动");
      }
      await db
        .update(schema.messages)
        .set({ supersededAt: new Date() })
        .where(eq(schema.messages.id, reply.id));
      let result: Awaited<ReturnType<typeof redispatchMessage>>;
      try {
        result = await redispatchMessage(ctx, {
          messageId: reply.replyToId,
          onlyMemberIds: [seat.id],
          force: true,
        });
      } catch (error) {
        // 重派失败恢复旧回复，不出现旧回复藏了、新回复没派。
        await db
          .update(schema.messages)
          .set({ supersededAt: null })
          .where(eq(schema.messages.id, reply.id));
        throw error;
      }
      ctx.invalidateQueries();
      return { ok: true, hostStatus: result.hostStatus };
    },
  }),

  regenerateImageReplyInPlace: defineAction({
    description:
      "原地重新生成生图座位的回复图片：新图替换原消息位置的旧图（旧图归档为旧版本、不进画廊与后续上下文），不新增用户消息或回复，会话消息条数不变。提示词走提炼层（引用式指令提取最近的干净提示词、解析画幅），实际 prompt 更新进原问题的发送快照可核对。请求落库排队后立即返回、后台认领生成（避开单次请求 30 秒墙钟预算，msg296 实证同步执行会付费却换不上图），完成原地替换、失败原因写回原消息；每分钟定时同步兜底认领，关页面也能跑完。付费调用走幂等账本（消息+prompt 哈希+意图键）：界面每次点击带新 idempotencyKey 表示明确再生成一次，不带键的 agent/post_submit 重复执行同一重生只许一次真实付费调用、重复时复用已存结果图；接口 429（明确未计费）自动重试一次，5xx/超时结果未知不自动重调防二次计费；生成失败保留旧图并把失败原因写进原消息正文与座位健康记录，不会无声无息。onlyIfNotRegenerated=true 时跳过已经原地重生过的消息。dryRun=true 只提炼 prompt 并报告将用的幂等键，不调用生图 API、不改任何数据——沙箱验证必须用 dryRun，禁止真实付费验证。",
    privileged: [privileged.apiHttp, privileged.secretCrypto, privileged.blobRead],
    request: z.object({
      messageIds: z.array(z.number().int().positive()).min(1).max(4),
      onlyIfNotRegenerated: z.boolean().default(false),
      dryRun: z.boolean().default(false),
      idempotencyKey: z.string().max(120).default(""),
    }),
    response: z.object({
      results: z.array(
        z.object({
          messageId: z.number(),
          ok: z.boolean(),
          skipped: z.boolean(),
          detail: z.string(),
          promptChars: z.number(),
          aspectLabel: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      const intentFor = (messageId: number) =>
        args.idempotencyKey
          ? `ui:${args.idempotencyKey}`
          : `regen:${messageId}`;
      if (args.dryRun) {
        const results = await runImageRegenInPlace(ctx, {
          messageIds: args.messageIds,
          onlyIfNotRegenerated: args.onlyIfNotRegenerated,
          dryRun: true,
          intentFor,
        });
        return { results };
      }
      // 后台队列：校验后落行立即返回，生成在后台认领执行，
      // 不再堵在单次请求里撞 30 秒墙钟预算（msg296 实证）。
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const results: ImageRegenResult[] = [];
      for (const messageId of args.messageIds) {
        const [reply] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, messageId))
          .limit(1);
        const seat =
          reply && reply.memberId !== null
            ? resolveMember(members, reply.memberId)
            : null;
        if (
          !reply ||
          reply.senderType !== "member" ||
          reply.memberId === null ||
          reply.replyToId === null ||
          reply.sessionId === null ||
          !seat ||
          !isImageSeat(seat) ||
          !seat.enabled
        ) {
          results.push({
            messageId,
            ok: false,
            skipped: false,
            detail: "这条回复不是生图座位的，未做任何改动",
            promptChars: 0,
            aspectLabel: "",
          });
          continue;
        }
        const alreadyRegenerated =
          reply.editHistory.includes("已原地替换") ||
          reply.content.includes("实际发给生图 API 的 prompt 见发送预览");
        if (args.onlyIfNotRegenerated && alreadyRegenerated) {
          results.push({
            messageId,
            ok: true,
            skipped: true,
            detail: "这条已经原地重生过，跳过不重复生成",
            promptChars: 0,
            aspectLabel: "",
          });
          continue;
        }
        if (!isApiDirectReady(seat)) {
          results.push({
            messageId,
            ok: false,
            skipped: false,
            detail: "生图座位直连未就绪（Key/地址），旧图保留不动",
            promptChars: 0,
            aspectLabel: "",
          });
          continue;
        }
        const intent = intentFor(messageId);
        const [job] = await db
          .insert(schema.imageRegenJobs)
          .values({
            messageId,
            intent,
            onlyIfNotRegenerated: args.onlyIfNotRegenerated,
            status: "pending",
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoNothing()
          .returning({ id: schema.imageRegenJobs.id });
        if (job) {
          const base = stripImageRegenNotes(reply.content);
          await db
            .update(schema.messages)
            .set({
              content: [base, imageRegenPendingNote]
                .filter(Boolean)
                .join("\n"),
            })
            .where(eq(schema.messages.id, reply.id));
        }
        results.push({
          messageId,
          ok: true,
          skipped: false,
          detail: job
            ? "已加入后台队列重新生成，完成后原地替换这张图（不新增消息）；生成约需半分钟，失败原因会写回这条消息"
            : "同一次重新生成已在后台队列中，不重复排队、不会重复计费",
          promptChars: 0,
          aspectLabel: "",
        });
      }
      kickImageRegenJobs(ctx);
      ctx.invalidateQueries();
      return { results };
    },
  }),
  auditImageGenerations: defineAction({
    description:
      "只读审计付费生图调用（不调用任何模型、不烧余额）：列出幂等账本 claim、最近生图座位回复与生成附件（含被原地替换归档的旧图）、生图直连派发记录，用于对账后台账单（如 gemini-nano-banana-3 每张 $0.09）。注意：幂等账本上线前的调用、沙箱里真实验证的调用、总管中转 helper 调用不在本库账本内，需结合后台账单与记录逐条核对；沙箱验证禁止真实付费调用，必须用 regenerateImageReplyInPlace 的 dryRun。",
    request: z.object({
      sinceHours: z.number().min(1).max(720).default(48),
    }),
    response: z.object({
      claims: z.array(
        z.object({
          claimKey: z.string(),
          anchorMessageId: z.number(),
          memberId: z.number(),
          modelName: z.string(),
          promptChars: z.number(),
          intent: z.string(),
          status: z.string(),
          error: z.string(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
      imageReplies: z.array(
        z.object({
          messageId: z.number(),
          sessionId: z.number().nullable(),
          memberId: z.number().nullable(),
          senderName: z.string(),
          senderModel: z.string(),
          route: z.string(),
          durationMs: z.number().nullable(),
          edited: z.boolean(),
          createdAt: z.string(),
        }),
      ),
      generatedAttachments: z.array(
        z.object({
          attachmentId: z.number(),
          messageId: z.number().nullable(),
          sessionId: z.number().nullable(),
          filename: z.string(),
          origin: z.string(),
          sizeBytes: z.number(),
          createdAt: z.string(),
        }),
      ),
      imageDispatches: z.array(
        z.object({
          dispatchId: z.number(),
          userMessageId: z.number(),
          memberId: z.number(),
          modelName: z.string(),
          status: z.string(),
          attempts: z.number(),
          error: z.string(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
      note: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const since = new Date(Date.now() - args.sinceHours * 3600_000);
      const members = await loadMembers(ctx);
      const imageMemberIds = members
        .filter((member) => isImageSeat(member))
        .map((member) => member.id);
      const claimRows = await db
        .select()
        .from(schema.imageGenerationClaims)
        .orderBy(desc(schema.imageGenerationClaims.createdAt))
        .limit(50);
      const replyRows =
        imageMemberIds.length > 0
          ? await db
              .select()
              .from(schema.messages)
              .where(
                and(
                  inArray(schema.messages.memberId, imageMemberIds),
                  eq(schema.messages.senderType, "member"),
                  gt(schema.messages.createdAt, since),
                ),
              )
              .orderBy(desc(schema.messages.id))
              .limit(50)
          : [];
      const attachmentRows = await db
        .select()
        .from(schema.attachments)
        .where(
          and(
            eq(schema.attachments.kind, "image"),
            gt(schema.attachments.createdAt, since),
          ),
        )
        .orderBy(desc(schema.attachments.id))
        .limit(50);
      const dispatchRows =
        imageMemberIds.length > 0
          ? await db
              .select()
              .from(schema.directDispatches)
              .where(
                and(
                  inArray(schema.directDispatches.memberId, imageMemberIds),
                  gt(schema.directDispatches.createdAt, since),
                ),
              )
              .orderBy(desc(schema.directDispatches.id))
              .limit(50)
          : [];
      return {
        claims: claimRows.map((row) => ({
          claimKey: row.claimKey,
          anchorMessageId: row.anchorMessageId,
          memberId: row.memberId,
          modelName: row.modelName,
          promptChars: row.promptChars,
          intent: row.intent,
          status: row.status,
          error: row.error,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        })),
        imageReplies: replyRows.map((row) => ({
          messageId: row.id,
          sessionId: row.sessionId,
          memberId: row.memberId,
          senderName: row.senderName,
          senderModel: row.senderModel,
          route: row.route,
          durationMs: row.durationMs,
          edited: row.editHistory !== "[]" && row.editHistory !== "",
          createdAt: row.createdAt.toISOString(),
        })),
        generatedAttachments: attachmentRows.map((row) => ({
          attachmentId: row.id,
          messageId: row.messageId,
          sessionId: row.sessionId,
          filename: row.filename,
          origin: row.origin,
          sizeBytes: row.sizeBytes,
          createdAt: row.createdAt.toISOString(),
        })),
        imageDispatches: dispatchRows.map((row) => ({
          dispatchId: row.id,
          userMessageId: row.userMessageId,
          memberId: row.memberId,
          modelName: row.modelName,
          status: row.status,
          attempts: row.attempts,
          error: row.error ?? "",
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        })),
        note: "账本上线后的直连付费生图每次真实调用必有一条 claim；同键重复执行复用结果不新增调用。账本上线前/沙箱真实验证/总管中转 helper 的调用不在此列，以中转站后台账单为准逐条对时间。",
      };
    },
  }),

  setContextAssemblyMode: defineAction({
    description:
      "切换单独模型上下文组装模式：ledger=账本组装（每成员身份文档+背景/置顶+摘要+预算内最近原文+旧消息索引/回读+引用全文，默认已接管）；legacy=一键回滚旧组装（摘要后全部原文）。只改组装选段，不删消息/摘要/账本，切换后下一次发送生效，发送预览可见 assemblyMode。",
    request: z.object({ mode: z.enum(["ledger", "legacy"]) }),
    response: z.object({ mode: z.enum(["ledger", "legacy"]) }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      await setContextAssemblyMode(ctx, args.mode);
      ctx.invalidateQueries();
      return { mode: args.mode };
    },
  }),

  auditContextLedger: defineAction({
    description:
      "上下文账本对账与零付费模拟验证：报告当前组装模式（ledger 已接管/legacy 已回滚）、成员×会话账本行（水位/摘要/预算/档位/频道）、派发快照对比统计、历史快照复算，并对每个会话×外部文本座位模拟 legacy 与 ledger 两种组装对比输入量与不变量（身份文档/背景/置顶/摘要/当前问题/引用全文齐全、账本尾巴是旧选段后缀、省略必带索引、账本不大于旧组装）。backfill=true 时从已有证据回填账本行。只读模拟、不派发、不调用任何模型、零付费。",
    request: z.object({
      backfill: z.boolean().default(false),
      sessionId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      gaps: z.array(z.string()),
      backfilled: z.number(),
      ledger: z.array(
        z.object({
          memberId: z.number(),
          memberName: z.string(),
          sessionId: z.number(),
          sessionTitle: z.string(),
          mode: z.string(),
          watermarkMessageId: z.number().nullable(),
          summaryUpToMessageId: z.number().nullable(),
          summaryVersion: z.number(),
          windowTokens: z.number().nullable(),
          budgetTokens: z.number().nullable(),
          tier: z.number(),
          route: z.string(),
          channelId: z.number().nullable(),
          lastDispatchMessageId: z.number().nullable(),
          lastAssemblyHash: z.string(),
          lastAssemblyChars: z.number(),
          dispatchCount: z.number(),
          shadowCheckCount: z.number(),
          shadowDiffCount: z.number(),
          lastShadowDiff: z.string(),
          updatedAt: z.string(),
        }),
      ),
      snapshotStats: z.object({
        total: z.number(),
        matched: z.number(),
        diffs: z.number(),
        recentDiffs: z.array(z.string()),
      }),
      historicalShadowChecks: z.object({
        total: z.number(),
        matched: z.number(),
        diffs: z.number(),
        examples: z.array(z.string()),
      }),
      switchReadiness: z.object({
        ready: z.boolean(),
        reason: z.string(),
      }),
      assemblyMode: z.enum(["ledger", "legacy"]),
      simulation: z.object({
        rows: z.array(
          z.object({
            sessionId: z.number(),
            sessionTitle: z.string(),
            memberName: z.string(),
            historyCount: z.number(),
            legacyTokens: z.number(),
            ledgerTokens: z.number(),
            savedPercent: z.number(),
            omittedCount: z.number(),
            budgetTokens: z.number().nullable(),
            quoteFullIncluded: z.boolean().nullable(),
            checksPassed: z.boolean(),
            failures: z.array(z.string()),
          }),
        ),
        totalLegacyTokens: z.number(),
        totalLedgerTokens: z.number(),
        checksPassed: z.number(),
        checksFailed: z.number(),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const members = await loadMembers(ctx);
      const sessionRows = await db.select().from(schema.sessions);
      const sessionById = new Map(sessionRows.map((row) => [row.id, row]));
      let backfilled = 0;
      if (args.backfill) {
        // 从已有证据回填：最近发送快照（每成员每会话取最新一条）、
        // Hub 水位、频道映射、Hub 档位。只补缺行，不覆盖影子期
        // 已记录的行与计数。
        const snapshotMessages = await db
          .select({
            id: schema.messages.id,
            sessionId: schema.messages.sessionId,
            contextSnapshot: schema.messages.contextSnapshot,
          })
          .from(schema.messages)
          .where(ne(schema.messages.contextSnapshot, ""))
          .orderBy(desc(schema.messages.id))
          .limit(800);
        const latest = new Map<
          string,
          { memberId: number; sessionId: number; messageId: number; entry: Assembly }
        >();
        for (const message of snapshotMessages) {
          if (message.sessionId === null) continue;
          for (const entry of parseContextSnapshot(message.contextSnapshot)) {
            if (entry.memberId === null) continue;
            const key = `${entry.memberId}:${message.sessionId}`;
            if (!latest.has(key)) {
              latest.set(key, {
                memberId: entry.memberId,
                sessionId: message.sessionId,
                messageId: message.id,
                entry,
              });
            }
          }
        }
        const watermarkRows = await db
          .select()
          .from(schema.appMeta)
          .where(like(schema.appMeta.key, "hub-watermark:%"));
        const watermarks = new Map<string, HubWatermark>();
        for (const row of watermarkRows) {
          try {
            const parsed = JSON.parse(row.value) as Partial<HubWatermark>;
            const memberId = Number(row.key.split(":")[1] ?? 0);
            if (memberId && typeof parsed.sessionId === "number" && typeof parsed.lastMessageId === "number") {
              watermarks.set(`${memberId}:${parsed.sessionId}`, {
                sessionId: parsed.sessionId,
                sessionTitle: parsed.sessionTitle ?? "",
                lastMessageId: parsed.lastMessageId,
                summaryUpToMessageId: parsed.summaryUpToMessageId ?? null,
                summaryUpdatedAt: parsed.summaryUpdatedAt ?? null,
                backgroundHash: parsed.backgroundHash ?? "",
                channelId: typeof parsed.channelId === "number" ? parsed.channelId : 0,
              });
            }
          } catch {
            // 损坏水位跳过，不阻断回填。
          }
        }
        const keys = new Set([...latest.keys(), ...watermarks.keys()]);
        for (const key of keys) {
          const [memberIdText, sessionIdText] = key.split(":");
          const memberId = Number(memberIdText ?? 0);
          const sessionId = Number(sessionIdText ?? 0);
          const session = sessionById.get(sessionId);
          const member = members.find((row) => row.id === memberId);
          if (!session || !member) continue;
          const found = latest.get(key);
          const watermark = watermarks.get(key);
          const entry = found?.entry;
          const channel =
            session.directMemberId === null
              ? await loadSessionChannel(ctx, session.id).catch(() => null)
              : null;
          const [inserted] = await db
            .insert(schema.memberSessionContext)
            .values({
              memberId,
              sessionId,
              mode:
                (await loadContextAssemblyMode(ctx)) === "ledger"
                  ? "live"
                  : "shadow",
              watermarkMessageId:
                watermark?.lastMessageId ??
                (entry
                  ? (entry.contextMessages[entry.contextMessages.length - 1]?.id ??
                    entry.summaryUpToMessageId)
                  : null),
              summaryText: session.contextSummary,
              summaryUpToMessageId: session.summaryUpToMessageId,
              summaryVersion: await latestSummaryVersion(ctx, session.id),
              windowTokens: entry?.windowTokens ?? contextWindowOf(member),
              budgetTokens: entry ? ledgerBudgetTokens(session, entry) : null,
              tier: entry ? ledgerTierOf(entry) : 0,
              route: entry?.route ?? (isClaudeSeat(member) ? "hub" : "api"),
              channelId: channel?.channelId ?? (watermark?.channelId || null),
              lastDispatchMessageId: found?.messageId ?? watermark?.lastMessageId ?? null,
              lastAssemblyHash: entry ? strongHash(entry.assembledText) : "",
              lastAssemblyChars: entry?.assembledText.length ?? 0,
              lastEstimatedTokens: entry?.estimatedTokens ?? 0,
            })
            .onConflictDoNothing()
            .returning({ id: schema.memberSessionContext.id });
          if (inserted) backfilled += 1;
        }
      }
      const ledgerRows = await db
        .select()
        .from(schema.memberSessionContext)
        .where(
          args.sessionId !== null
            ? eq(schema.memberSessionContext.sessionId, args.sessionId)
            : undefined,
        )
        .orderBy(desc(schema.memberSessionContext.updatedAt))
        .limit(200);
      const snapshots = await db
        .select()
        .from(schema.contextDispatchSnapshots)
        .orderBy(desc(schema.contextDispatchSnapshots.id))
        .limit(200);
      const recentDiffs = snapshots
        .filter((row) => !row.shadowMatch)
        .slice(0, 10)
        .map(
          (row) =>
            `消息 #${row.userMessageId} 成员 ${row.memberId}：${row.shadowDiff}`,
        );
      // 历史快照影子复算（只读、不派发）：拿最近带快照的用户消息，
      // 按账本规则独立复算选段与当时实际组装对比，验证影子对比
      // 逻辑本身；摘要覆盖点以快照当时为准，不与当前会话比。
      const historicalMessages = await db
        .select()
        .from(schema.messages)
        .where(ne(schema.messages.contextSnapshot, ""))
        .orderBy(desc(schema.messages.id))
        .limit(60);
      const historyBySession = new Map<number, ContextRow[]>();
      let historicalTotal = 0;
      let historicalMatched = 0;
      const historicalExamples: string[] = [];
      for (const message of historicalMessages) {
        if (message.sessionId === null) continue;
        const session = sessionById.get(message.sessionId);
        if (!session) continue;
        if (!historyBySession.has(message.sessionId)) {
          historyBySession.set(
            message.sessionId,
            await loadSessionHistory(ctx, message.sessionId),
          );
        }
        const history = (historyBySession.get(message.sessionId) ?? []).filter(
          (row) => row.id < message.id,
        );
        for (const entry of parseContextSnapshot(message.contextSnapshot)) {
          if (entry.memberId === null) continue;
          const member = members.find((row) => row.id === entry.memberId);
          if (!member) continue;
          const compare = shadowCompareAssembly({
            session,
            history,
            member,
            entry,
            historical: true,
          });
          historicalTotal += 1;
          if (compare.match) {
            historicalMatched += 1;
          } else if (historicalExamples.length < 10) {
            historicalExamples.push(
              `消息 #${message.id} 成员 ${member.name}：${compare.diff}`,
            );
          }
        }
      }
      const assemblyMode = await loadContextAssemblyMode(ctx);
      // 零付费模拟组装对比：真实历史、模拟问题与引用，只组装
      // 不派发。验证账本选段不丢关键块、长会话输入量下降。
      const simGlobalContext = await loadGlobalContext(ctx);
      const simMembers = members.filter(
        (member) =>
          isExternalConnected(member) &&
          !isImageSeat(member) &&
          member.enabled &&
          !member.hidden,
      );
      const simSessions = sessionRows
        .filter(
          (session) =>
            args.sessionId === null || session.id === args.sessionId,
        )
        .sort(
          (a, b) =>
            (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0),
        )
        .slice(0, 12);
      const simulationRows: {
        sessionId: number;
        sessionTitle: string;
        memberName: string;
        historyCount: number;
        legacyTokens: number;
        ledgerTokens: number;
        savedPercent: number;
        omittedCount: number;
        budgetTokens: number | null;
        quoteFullIncluded: boolean | null;
        checksPassed: boolean;
        failures: string[];
      }[] = [];
      for (const session of simSessions) {
        const history = await loadSessionHistory(ctx, session.id);
        const nonSystem = history.filter(
          (row) => row.senderType !== "system",
        );
        if (nonSystem.length === 0) continue;
        const quoteRow = [...nonSystem]
          .reverse()
          .find((row) => row.content.trim().length >= 20);
        const simQuote = quoteRow
          ? {
              messageId: quoteRow.id,
              senderName: quoteRow.senderName,
              excerpt: quoteRow.content.trim().slice(0, 300),
            }
          : null;
        for (const member of simMembers) {
          const identity = identityInjection(member, members, {
            modelName: selectedModelOf(member),
            sessionTitle: session.title,
            direct: session.directMemberId === member.id,
          });
          const baseOptions = {
            scope: session.contextScope,
            targetMemberId: member.id,
            targetMemberName: vendorName(member),
            currentContent: "模拟问题：请结合上下文与引用回答。",
            currentSenderName: "Wang",
            currentQuote: simQuote,
            vision: visionSupportOf(member),
            globalContext: simGlobalContext,
            windowTokens: contextWindowOf(member),
            calibrationFactor: member.usageCalibration,
            identity,
          };
          const legacy = assembleContext(session, history, {
            ...baseOptions,
            ledger: false,
          });
          const ledger = assembleContext(session, history, {
            ...baseOptions,
            ledger: true,
          });
          const failures: string[] = [];
          const text = ledger.assembledText;
          if (identity.text && !text.includes(identity.text.slice(0, 40)))
            failures.push("身份文档缺失");
          if (
            simGlobalContext.trim() &&
            !text.includes(simGlobalContext.trim().slice(0, 40))
          )
            failures.push("圆桌背景缺失");
          if (
            session.pinnedContext.trim() &&
            !text.includes(session.pinnedContext.trim().slice(0, 40))
          )
            failures.push("置顶背景缺失");
          if (
            session.contextScope !== "question" &&
            session.contextSummary.trim() &&
            !text.includes(session.contextSummary.trim().slice(0, 40))
          )
            failures.push("摘要缺失");
          if (!text.includes("模拟问题：请结合上下文与引用回答。"))
            failures.push("当前问题缺失");
          const legacyIds = legacy.contextMessages.map((row) => row.id);
          const ledgerIds = ledger.contextMessages.map((row) => row.id);
          const isSuffix =
            ledgerIds.length <= legacyIds.length &&
            ledgerIds.every(
              (id, index) =>
                legacyIds[legacyIds.length - ledgerIds.length + index] ===
                id,
            );
          if (!isSuffix) failures.push("账本尾巴不是旧选段后缀");
          if (ledger.ledgerOmittedCount > 0 && ledger.indexCount === 0)
            failures.push("省略更早原文但无旧消息索引");
          if (ledger.estimatedTokens > legacy.estimatedTokens)
            failures.push("账本组装大于旧组装");
          const quoteFullIncluded = quoteRow
            ? text.includes(quoteRow.content.trim().slice(0, 120))
            : null;
          if (quoteFullIncluded === false)
            failures.push("引用全文未带上");
          simulationRows.push({
            sessionId: session.id,
            sessionTitle: session.title,
            memberName: vendorName(member),
            historyCount: nonSystem.length,
            legacyTokens: legacy.estimatedTokens,
            ledgerTokens: ledger.estimatedTokens,
            savedPercent:
              legacy.estimatedTokens > 0
                ? Math.round(
                    (1 - ledger.estimatedTokens / legacy.estimatedTokens) *
                      1000,
                  ) / 10
                : 0,
            omittedCount: ledger.ledgerOmittedCount,
            budgetTokens: ledger.ledgerBudgetTokens,
            quoteFullIncluded,
            checksPassed: failures.length === 0,
            failures,
          });
        }
      }
      const ready = assemblyMode === "ledger";
      return {
        gaps: [
          assemblyMode === "ledger"
            ? "账本已接管外部组装：身份文档+圆桌/置顶背景+摘要+该成员预算内最近原文+旧消息索引/回读+引用全文（超 6000 字截取标注）；Hub 成员走水位增量（账本的 Hub 形态）；讨论/互评/综合轮保留完整原文。"
            : "当前已回滚旧组装：外部座位发摘要后全部原文；账本数据保留，恢复 ledger 即重新接管。",
          "旧组装保留一键回滚：上下文面板「单独上下文」或 setContextAssemblyMode legacy；回滚只改选段，不删消息/摘要/账本。",
          "外部 API 无状态，身份文档与摘要每次仍需带上（固定前缀可吃 prompt 缓存）；省的是历史原文重发。省略段摘要未覆盖时自动请求总管增量压缩。",
        ],
        backfilled,
        ledger: ledgerRows.map((row) => ({
          memberId: row.memberId,
          memberName:
            members.find((member) => member.id === row.memberId)?.name ??
            `#${row.memberId}`,
          sessionId: row.sessionId,
          sessionTitle: sessionById.get(row.sessionId)?.title ?? `#${row.sessionId}`,
          mode: row.mode,
          watermarkMessageId: row.watermarkMessageId,
          summaryUpToMessageId: row.summaryUpToMessageId,
          summaryVersion: row.summaryVersion,
          windowTokens: row.windowTokens,
          budgetTokens: row.budgetTokens,
          tier: row.tier,
          route: row.route,
          channelId: row.channelId,
          lastDispatchMessageId: row.lastDispatchMessageId,
          lastAssemblyHash: row.lastAssemblyHash,
          lastAssemblyChars: row.lastAssemblyChars,
          dispatchCount: row.dispatchCount,
          shadowCheckCount: row.shadowCheckCount,
          shadowDiffCount: row.shadowDiffCount,
          lastShadowDiff: row.lastShadowDiff,
          updatedAt: row.updatedAt.toISOString(),
        })),
        snapshotStats: {
          total: snapshots.length,
          matched: snapshots.filter((row) => row.shadowMatch).length,
          diffs: snapshots.filter((row) => !row.shadowMatch).length,
          recentDiffs,
        },
        historicalShadowChecks: {
          total: historicalTotal,
          matched: historicalMatched,
          diffs: historicalTotal - historicalMatched,
          examples: historicalExamples,
        },
        switchReadiness: {
          ready,
          reason: ready
            ? `账本组装已接管（历史快照复算 ${historicalMatched}/${historicalTotal} 一致，模拟对比见 simulation）；异常时一键回滚 legacy`
            : "当前已回滚旧组装（legacy）；setContextAssemblyMode ledger 恢复账本组装",
        },
        assemblyMode,
        simulation: {
          rows: simulationRows,
          totalLegacyTokens: simulationRows.reduce(
            (sum, row) => sum + row.legacyTokens,
            0,
          ),
          totalLedgerTokens: simulationRows.reduce(
            (sum, row) => sum + row.ledgerTokens,
            0,
          ),
          checksPassed: simulationRows.filter((row) => row.checksPassed)
            .length,
          checksFailed: simulationRows.filter((row) => !row.checksPassed)
            .length,
        },
      };
    },
  }),

  stopWaiting: defineAction({
    description:
      "停止生成/停止等待：取消一条用户消息还没回来的派发（可只取消某位成员 memberId）。直连调用取消后即使 API 返回也不写回；Hub 派发取消后回复不再拉回这条；总管中转从队列移除。已回复的不受影响。",
    request: z.object({
      messageId: z.number().int().positive(),
      memberId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [message] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!message || message.senderType !== "user") {
        throw new Error("找不到这条用户消息");
      }
      const now = new Date();
      const memberFilter =
        args.memberId !== null ? [eq(schema.directDispatches.memberId, args.memberId)] : [];
      await db
        .update(schema.directDispatches)
        .set({ status: "cancelled", error: "已停止生成", updatedAt: now })
        .where(
          and(
            eq(schema.directDispatches.userMessageId, message.id),
            inArray(schema.directDispatches.status, ["pending", "processing"]),
            ...memberFilter,
          ),
        );
      const hubFilter =
        args.memberId !== null ? [eq(schema.hubDispatches.memberId, args.memberId)] : [];
      await db
        .update(schema.hubDispatches)
        .set({ status: "cancelled", error: "已停止等待", updatedAt: now })
        .where(
          and(
            eq(schema.hubDispatches.userMessageId, message.id),
            inArray(schema.hubDispatches.status, ["pending", "processing"]),
          // 已被同步认领绑定回复的行不取消：回复正在入库，
          // 取消会丢回复且认领 id 堵住其他派发。
          isNull(schema.hubDispatches.hubReplyMessageId),
            ...hubFilter,
          ),
        );
      await cancelExecutions(ctx, message, args.memberId, "cancelled", "用户停止等待");
      const members = await loadMembers(ctx);
      const replies = await db
        .select({ memberId: schema.messages.memberId })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.replyToId, message.id),
            eq(schema.messages.senderType, "member"),
            isNull(schema.messages.supersededAt),
          ),
        );
      const repliedIds = new Set(
        replies.map((r) => r.memberId).filter((id): id is number => id !== null),
      );
      const stillWaiting = args.memberId === null ? false : parseTargetIds(message.targetMemberIds).some((id) => {
        if (repliedIds.has(id)) return false;
        if (id === args.memberId) return false;
        const resolved = resolveMember(members, id);
        return resolved !== undefined && isReachableSeat(resolved);
      });
      if (!stillWaiting) {
        await db
          .update(schema.messages)
          .set({ hostStatus: repliedIds.size > 0 ? "replied" : "cancelled" })
          .where(eq(schema.messages.id, message.id));
      }
      if (message.sessionId !== null) {
        const stoppedNames =
          args.memberId !== null
            ? members
                .filter((member) => member.id === args.memberId)
                .map((member) => vendorName(member))
                .join("、")
            : "";
        await db.insert(schema.messages).values({
          sessionId: message.sessionId,
          senderType: "system",
          memberId: args.memberId,
          senderName: "系统",
          content: stoppedNames
            ? `已停止等待 ${stoppedNames} 的回复。`
            : "已停止生成，这条消息的等待已取消。",
          targetMemberIds: "[]",
          hostStatus: null,
          replyToId: message.id,
        });
      }
      // 这条若是流水线当前步，停止等待即停止整条链，后面的
      // 步骤不再自动执行。
      const chainStepRows = await db
        .select()
        .from(schema.chainSteps)
        .where(eq(schema.chainSteps.userMessageId, message.id));
      for (const stepRow of chainStepRows) {
        // 并行步同组其他成员的派发一并取消，不留半步在跑。
        const siblingRows = await db
          .select()
          .from(schema.chainSteps)
          .where(
            and(
              eq(schema.chainSteps.chainId, stepRow.chainId),
              eq(schema.chainSteps.stepIndex, stepRow.stepIndex),
            ),
          );
        for (const sibling of siblingRows) {
          if (!sibling.userMessageId) continue;
          await db
            .update(schema.directDispatches)
            .set({ status: "cancelled", error: "流水线已停止", updatedAt: now })
            .where(
              and(
                eq(schema.directDispatches.userMessageId, sibling.userMessageId),
                inArray(schema.directDispatches.status, ["pending", "processing"]),
              ),
            );
          await db
            .update(schema.hubDispatches)
            .set({ status: "cancelled", error: "流水线已停止", updatedAt: now })
            .where(
              and(
                eq(schema.hubDispatches.userMessageId, sibling.userMessageId),
                inArray(schema.hubDispatches.status, ["pending", "processing"]),
              // 已被同步认领绑定回复的行不取消：回复正在入库，
              // 取消会丢回复且认领 id 堵住其他派发。
              isNull(schema.hubDispatches.hubReplyMessageId),
              ),
            );
        }
        await db
          .update(schema.chainRuns)
          .set({ status: "cancelled", updatedAt: now })
          .where(
            and(
              eq(schema.chainRuns.id, stepRow.chainId),
              inArray(schema.chainRuns.status, ["running", "failed"]),
            ),
          );
        await db
          .update(schema.chainSteps)
          .set({ status: "cancelled", updatedAt: now })
          .where(
            and(
              eq(schema.chainSteps.chainId, stepRow.chainId),
              inArray(schema.chainSteps.status, ["pending", "dispatching", "running", "failed"]),
            ),
          );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  diagnoseImageChain: defineAction({
    description:
      "供总管 agent 诊断图片可见性链路（只读、不调用任何模型、不烧余额）：取最近的图片附件，实测服务端能否经 blobRead 读到图片字节（字节数与解析路径）、blob URL 形态、各成员视觉支持标注（yes/no/unknown），并探测 Hub 媒体上传相关接口是否存在。成员说看不到图时先跑这个定位断点。",
    request: z.object({
      sessionId: z.number().int().positive().nullable().default(null),
      // true 时向 Hub 上传一张 1px 测试图探文件交付路径（不调
      // 模型、不烧余额）：上传响应字段、未登录下载、登录下载哈希。
      probeUpload: z.boolean().default(false),
      // >0 时改传同尺寸零填充 .mp4 探针，测 Hub 大文件上传阈值。
      probeUploadSizeKb: z.number().int().min(0).max(10240).default(0),
      // true 时在 Hub 探附件字段变体与成员令牌接口（专用探针
      // 频道发无 @ 测试消息，不触发任何成员、不烧额度）。
      probeHubChannel: z.boolean().default(false),
    }),
    response: z.object({
      attachments: z.array(
        z.object({
          id: z.number(),
          filename: z.string(),
          mimeType: z.string(),
          sizeBytes: z.number(),
          origin: z.string(),
          urlShape: z.string(),
          bytesReadable: z.boolean(),
          bytesRead: z.number(),
          readDebug: z.string(),
        }),
      ),
      members: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          modelName: z.string(),
          vision: z.enum(["yes", "no", "unknown"]),
          route: z.string(),
        }),
      ),
      hubMediaPaths: z.array(z.string()),
      note: z.string(),
    }),
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.attachments)
        .where(
          args.sessionId !== null
            ? and(
                eq(schema.attachments.kind, "image"),
                eq(schema.attachments.sessionId, args.sessionId),
              )
            : eq(schema.attachments.kind, "image"),
        )
        .orderBy(desc(schema.attachments.id))
        .limit(4);
      const attachments = [];
      for (const row of rows) {
        let url = "";
        try {
          url = await ctx.blobs.getUrl(row.blobKey);
        } catch {
          url = "";
        }
        let bytesReadable = false;
        let bytesRead = 0;
        let readDebug = "";
        try {
          const result = await ctx.executePrivileged(privileged.blobRead, {
            spaceDir: ctx.spaceDir,
            blobKey: row.blobKey,
            expectedSize: row.sizeBytes,
            offset: 0,
            length: 0,
            expectedMtimeMs: row.createdAt.getTime(),
            maxBytes: 6 * 1024 * 1024,
          });
          bytesReadable = result.ok && result.dataBase64.length > 0;
          bytesRead = result.sizeBytes;
          readDebug = result.ok
            ? result.debug
            : `${result.error ?? "读取失败"} | ${result.debug}`;
        } catch (error) {
          readDebug = `blobRead 调用失败：${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`;
        }
        attachments.push({
          id: row.id,
          filename: row.filename,
          mimeType: row.mimeType,
          sizeBytes: row.sizeBytes,
          origin: row.origin,
          urlShape: url.startsWith("./blobs/")
            ? "relative ./blobs/<key>"
            : url
              ? `other: ${url.slice(0, 40)}`
              : "empty",
          bytesReadable,
          bytesRead,
          readDebug,
        });
      }
      const memberRows = await loadMembers(ctx);
      const members = memberRows
        .filter((member) => member.kind === "ai" && !member.hidden)
        .map((member) => ({
          id: member.id,
          name: vendorName(member),
          modelName: member.modelName,
          vision: visionSupportOf(member),
          route: isImageSeat(member)
            ? "生图座位（参考图 inlineData/描述）"
            : member.providerType === "muse"
              ? member.isHost
                ? "总管（队列 attachments + getAttachmentImage 取图）"
                : "Hub 派发（原图附到成员频道，hubctl fetch 端到端取文件）"
              : member.apiKeyCipher
                ? "API 直连（image_url 内容块）"
                : "总管中转（队列 attachments + getAttachmentImage 取图）",
        }));
      // Hub 媒体上传接口探测：GET 候选路径，405=路由存在但方法不对，
      // 404=不存在。只读探测，不上传任何东西。
      const hubMediaPaths: string[] = [];
      try {
        const config = await loadHubConfig(ctx);
        if (hubConfigured(config)) {
          const candidates = [
            "/api/media",
            "/api/media/upload",
            "/api/upload",
            "/api/attachments",
            "/api/files",
            "/api/files/upload",
            "/api/openapi.json",
            "/api/docs",
            "/api/media/probe-nonexistent",
            "/api/channels/1/attachments",
            "/api/channels/1/upload",
            "/api/channels/1/media",
          ];
          for (const candidate of candidates) {
            try {
              await hubCall(ctx, candidate, {}, "探测 Hub 媒体接口");
              hubMediaPaths.push(`GET ${candidate} -> 2xx（存在）`);
            } catch (error) {
              const message =
                error instanceof Error ? error.message : "unknown";
              const status = message.match(/Hub 返回 (\d+)/)?.[1] ?? "?";
              hubMediaPaths.push(`GET ${candidate} -> ${status}`);
            }
          }
          // 未登录探测：成员在自己工作区 curl 下载链接时没有
          // Hub 登录态。401=媒体接口要登录（链接成员下不了，
          // 需另想交付）；404=路由公开、file_id 即能力凭证。
          if (config) try {
            const unauth = await ctx.executePrivileged(privileged.apiHttp, {
              url: `${config.baseUrl.replace(/\/+$/, "")}/api/media/probe-nonexistent`,
              method: "GET",
              apiKey: null,
              bodyJson: null,
              timeoutMs: 15_000,
              allowedHost: new URL(config.baseUrl).hostname,
              allowPrivateDns: false,
              allowFakeIpDns: true,
              headersJson: null,
              allowCrossHostRedirect: false,
            });
            hubMediaPaths.push(
              `GET /api/media/<file_id> 未登录 -> ${unauth.status}（401=要登录成员下不了；404=公开路由、file_id 为能力凭证）`,
            );
          } catch (error) {
            hubMediaPaths.push(
              `未登录媒体探测失败：${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
            );
          }
          if (args.probeUpload && config) {
            try {
              const probe = await probeHubMediaUpload(
                ctx,
                args.probeUploadSizeKb * 1024,
              );
              hubMediaPaths.push(
                `POST /api/media/upload ${args.probeUploadSizeKb > 0 ? `${args.probeUploadSizeKb}KB 零填充探针` : "1px 测试图"} -> file_id=${probe.fileId ? "有" : "无"}，响应字段=[${probe.responseKeys.join(",")}]，url 形态=${probe.urlShape}`,
              );
              if (probe.fileId) {
                const unauthReal = await ctx.executePrivileged(privileged.apiHttp, {
                  url: `${config.baseUrl.replace(/\/+$/, "")}/api/media/${probe.fileId}`,
                  method: "GET",
                  apiKey: null,
                  bodyJson: null,
                  timeoutMs: 15_000,
                  allowedHost: new URL(config.baseUrl).hostname,
                  allowPrivateDns: false,
                  allowFakeIpDns: true,
                  headersJson: null,
                  allowCrossHostRedirect: false,
                });
                hubMediaPaths.push(
                  `GET /api/media/<真实file_id> 未登录 -> ${unauthReal.status}（200=成员可直接 curl 下载；401=成员下不了）`,
                );
                const authed = await fetchHubMedia(ctx, probe.fileId);
                const hash = await sha256HexOfBytes(authed.bytes);
                hubMediaPaths.push(
                  `GET /api/media/<真实file_id> 登录下载 -> 成功，sha256=${hash.slice(0, 16)}…（与上传字节比对由调用方核）`,
                );
              }
            } catch (error) {
              hubMediaPaths.push(
                `上传探针失败：${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`,
              );
            }
          }
          if (args.probeHubChannel && config) {
            for (const path of ["/api/auth/me", "/api/users?page=1&page_size=5"]) {
              try {
                const data = await hubCall<Record<string, unknown>>(ctx, path, {}, "探测 Hub 接口");
                hubMediaPaths.push(`GET ${path} -> 2xx，字段=[${Object.keys(data).slice(0, 12).join(",")}]`);
              } catch (error) {
                hubMediaPaths.push(`GET ${path} -> ${error instanceof Error ? error.message.slice(0, 80) : "unknown"}`);
              }
            }
            try {
              const agents = await listHubAgents(ctx);
              hubMediaPaths.push(`Hub agents=${agents.length}，首个字段=[${agents[0] ? Object.keys(agents[0]).join(",") : "无"}]`);
            } catch (error) {
              hubMediaPaths.push(`agents 探测失败：${error instanceof Error ? error.message.slice(0, 80) : "unknown"}`);
            }
            try {
              let channelId: number | null = null;
              try {
                const created = await hubCall<{ id: number }>(ctx, "/api/channels", {
                  method: "POST",
                  body: { slug: "rt-attachment-probe", name: "附件探针（可删）", topic: "圆桌空间附件字段探针，无成员、不触发派发" },
                }, "创建附件探针频道");
                channelId = created.id;
              } catch {
                const page = await hubCall<{ items?: { id: number; slug: string }[] }>(ctx, "/api/channels?page=1&page_size=100&channel_type=group", {}, "查找附件探针频道");
                channelId = page.items?.find((item) => item.slug === "rt-attachment-probe")?.id ?? null;
              }
              if (!channelId) throw new Error("探针频道拿不到 id");
              const probe = await probeHubMediaUpload(ctx);
              const variants: { label: string; body: Record<string, unknown> }[] = [
                { label: "attachment_ids=[file_id]", body: { content: "附件探针A（无@，勿回复）", attachment_ids: [probe.fileId] } },
                { label: "attachments=[{file_id,url,...}]", body: { content: "附件探针B（无@，勿回复）", attachments: [{ file_id: probe.fileId, url: `/api/media/${probe.fileId}.png`, filename: "roundtable-probe-1px.png", mime: "image/png", kind: "image", size: 95 }] } },
                { label: "attachment_ids=[url]", body: { content: "附件探针C（无@，勿回复）", attachment_ids: [`/api/media/${probe.fileId}.png`] } },
              ];
              for (const variant of variants) {
                try {
                  const msg = await hubCall<Record<string, unknown>>(ctx, `/api/channels/${channelId}/messages`, { method: "POST", body: variant.body }, "发送附件探针消息");
                  const meta = (msg.meta ?? {}) as Record<string, unknown>;
                  hubMediaPaths.push(`探针 ${variant.label} -> 消息id=${String(msg.id ?? "?")}，meta字段=[${Object.keys(meta).join(",")}]，meta.attachments=${JSON.stringify(meta.attachments ?? null).slice(0, 200)}`);
                } catch (error) {
                  hubMediaPaths.push(`探针 ${variant.label} -> 失败：${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`);
                }
              }
            } catch (error) {
              hubMediaPaths.push(`附件字段探针失败：${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`);
            }
          }
        } else {
          hubMediaPaths.push("Hub 未配置，跳过探测");
        }
      } catch (error) {
        hubMediaPaths.push(
          `探测失败：${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`,
        );
      }
      return {
        attachments,
        members,
        hubMediaPaths,
        note: "bytesReadable=true 表示服务端能读到图片字节，直连 image_url 内容块与生图参考图都会带上本体；vision=no 的座位不发图并在文本里诚实标注。Hub 成员原图文件经 agent-bridge 端到端交付（成员 VM 里 hubctl.py fetch <file_id>），不经第三方文件托管。",
      };
    },
  }),

  getAttachmentImage: defineAction({
    description:
      "供总管 agent 取一张图片附件的字节（base64）：中转调用支持视觉的外部模型、给生图座位传参考图、或经 Hub 转交图片给执行号时，先用 listPendingMessages 的 imageAttachments 拿到 attachmentId，再用这个 action 取图存到本地后按多模态方式发送。图片本体不在队列文本里，attachments 里的 url 是空间相对路径、外部取不到，不要只发文件名就让成员评价图片。",
    request: z.object({
      attachmentId: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
      filename: z.string(),
      mimeType: z.string(),
      sizeBytes: z.number(),
      dataBase64: z.string(),
      error: z.string().nullable(),
    }),
    privileged: [privileged.blobRead],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      if (!row || row.kind !== "image") {
        return {
          ok: false,
          filename: row?.filename ?? "",
          mimeType: row?.mimeType ?? "",
          sizeBytes: row?.sizeBytes ?? 0,
          dataBase64: "",
          error: "这张图片附件不存在或不是图片",
        };
      }
      const attachment = await toAttachment(ctx, row, false);
      const image = await fetchAttachmentImage(ctx, attachment);
      if (!image) {
        return {
          ok: false,
          filename: row.filename,
          mimeType: row.mimeType,
          sizeBytes: row.sizeBytes,
          dataBase64: "",
          error: "没能从空间存储里读到这张图片的字节（可能超过 6MB 上限）",
        };
      }
      return {
        ok: true,
        filename: row.filename,
        mimeType: image.mimeType,
        sizeBytes: row.sizeBytes,
        dataBase64: image.dataBase64,
        error: null,
      };
    },
  }),

  listPendingMessages: defineAction({
    description:
      "供总管 agent 读取：待处理队列全貌——用户消息（每条带 targetMembers 被叫成员与 remainingTargetMembers 还没回复的成员，均含 id、名称、providerType、requestKind（image=生图座位 OpenAI 生图/Gemini 生图，chat=对话座位）、modelName、modelOptions、selectedModel、endpointUrl、connectionStatus、soulText；可选模型的成员 modelName 就是用户当次选的模型，调用 API 必须用它；每条另有 imageRequest 与 imageTargetMemberIds 标记生图请求（content 为用户画面描述原文，attachments 里的图片为图生图/改图参考，生成后用 postMemberMessage 的 images 把图片发回原会话，失败发文字说明、不要伪造图片）；imageAttachments 列出上下文里全部图片（含历史/生成图），用 getAttachmentImage(attachmentId) 取字节按多模态转交，成员 visionSupport 标明谁支持看图（DeepSeek=no）；另带 sessionId、会话标题与结构化上下文 contextScope/pinnedContext/contextSummary/contextMessages/estimatedTokens/assembledText，以及 contextsByMember 每位成员各自组装好的上下文——含 systemContext/contextMessages/currentText 原生多轮材料（直连已按 role 发送，中转优先同样组装）与等价全文 assembledText 兜底，不要先总结或改写用户问题）、pendingCompactions（待生成的上下文压缩摘要：要压缩的消息原文、已有摘要与置顶背景，增量更新为结构化五段摘要（结论/决定/关键数据/未决问题/原文锚点，锚点写 #消息id），生成后用 saveContextSummary 写回落版本）、pendingApprovals（已决定待转达的审批）、openApprovals（等 Wang 决定的审批）、pendingSoulSyncs（待同步的灵魂/角色文本全文）、openTasks（看板上未完成的任务）。已填 API Key 的外部座位由空间后端直连并行调用（directTargets 标状态），不在 remainingTargetMembers 里、不要重复调用；status=relayed 的座位才交回总管（直连凭据解不开或被 SSRF/DNS 网络守卫误杀时自动改走，或用户点「改走总管中转重试」）。多个外部成员要并行调用、谁先回谁先写回，思考默认开/推理 high，不要关 thinking 求快。每条另带 toolsEnabled（发送时联网/工具开关快照）与 toolDefinitions：toolsEnabled=true 且剩余成员里有外部文本座位时，调用其 API 必须带上 tools 定义让模型自己决定调用（web_search/fetch_url/current_time/search_session_history/calculator/weather/exchange_rate/translate/unit_convert/date_calc，只读，上限 6 步）；模型返回 tool_calls 时用 executeTool(sessionId, tool, args) 在空间后端真实执行、把结果以 tool 角色回喂继续循环，最终回复用 postMemberMessage 的 toolTrace 传每一步轨迹、usage 传各轮累计。通道不支持 function calling 时降级先搜后答：executeTool web_search 按用户问题搜一次注入材料再调用，并在回复开头标注降级；搜索未配置 Key 时如实说明未联网，不要假装。直连座位的工具循环由空间后端自动完成，不在 remaining 里不要重复调。每条 pending 另带 executions 数组（memberId / executionId / attempt / route / status）：写回回复时 executionId 必须传 executions 里该 memberId 的 executionId（postHostMessage 传总管自己的、postMemberMessage 传该成员的），只传 revision 不算数；写回返回 accepted:false 且带 executionId 时不要重新调用上游模型，把同一份内容（含 images）带上返回值里的 executionId 原样重试一次即可。",
    request: z.object({}),
    response: z.object({
      pending: z.array(
        z.object({
          messageId: z.number(),
          sessionId: z.number().nullable(),
          sessionTitle: z.string(),
          content: z.string(),
          senderName: z.string(),
          targetMemberNames: z.array(z.string()),
          targetMembers: z.array(memberSchema),
          remainingTargetMembers: z.array(memberSchema),
          // 生图请求标记：被叫成员里有生图座位（OpenAI 生图 /
          // Gemini 生图，targetMembers 里 requestKind="image"）时
          // imageRequest=true，imageTargetMemberIds 列出还没回图的
          // 生图成员。content 是用户原文（画面描述），attachments
          // 里的图片是图生图/改图参考。
          imageRequest: z.boolean(),
          imageTargetMemberIds: z.array(z.number()),
          // API 直连派发状态：pending/processing/failed 的座位由空间
          // 后端直连（或已失败等用户决定），不在 remainingTargetMembers
          // 里，总管不要调用；relayed 是用户点「改走总管中转重试」后
          // 交回总管的座位，会出现在 remainingTargetMembers 里。
          directTargets: z.array(
            z.object({
              memberId: z.number(),
              status: z.enum([
                "pending",
                "processing",
                "done",
                "failed",
                "relayed",
                "cancelled",
              ]),
              error: z.string().nullable(),
            }),
          ),
          hostStatus: hostStatusSchema,
          revision: z.number(),
          executions: z.array(z.object({ memberId: z.number(), executionId: z.number(), attempt: z.number(), route: z.string(), status: z.string(), toolsEnabled: z.boolean() })),
          roundKind: z.string(),
          // 工具开关快照 + 工具定义（OpenAI function calling 格式）：
          // 中转调用外部文本座位时原样带上，模型自主决定调用。
          toolsEnabled: z.boolean(),
          toolDefinitions: z.array(z.record(z.string(), z.unknown())),
          // 本次加载的技能包名（空 = 没加载）；指令全文已在该成员
          // contextsByMember 的 systemContext「技能包：X」块里，
          // 中转组装 system 时不要丢掉这一块。
          skillName: z.string(),
          createdAt: z.string(),
          // 结构化上下文：范围、置顶、摘要、原文与估算，及组装后
          // 完整文本（顶层为第一位被叫成员的组装；每位成员各自的
          // 在 contextsByMember，范围为 member 时各不相同）。
          contextScope: contextScopeSchema,
          pinnedContext: z.string(),
          contextSummary: z.string(),
          summaryUpToMessageId: z.number().nullable(),
          contextMessages: assembledContextSchema.shape.contextMessages,
          estimatedTokens: z.number(),
          assembledText: z.string(),
          contextsByMember: z.array(assembledContextSchema),
          // 这条消息带的附件：文件名/类型/大小/blob 引用与可下载
          // 地址，文本类含提取正文。图片按多模态发给支持视觉的
          // 模型，不支持就明确说明看不到。
          attachments: z.array(attachmentSchema),
          // 上下文里全部图片附件（含历史/生成图）：总管用
          // getAttachmentImage(attachmentId) 取字节，按多模态转交
          // 支持视觉的成员；visionSupport=no 的成员不要假装看过。
          imageAttachments: z.array(attachmentSchema),
          // 旧字段保留兼容：等同 contextMessages 的精简版。
          context: z.array(contextMessageSchema),
        }),
      ),
      recentContext: z.array(contextMessageSchema),
      pendingCompactions: z.array(
        z.object({
          sessionId: z.number(),
          sessionTitle: z.string(),
          upToMessageId: z.number(),
          existingSummary: z.string(),
          pinnedContext: z.string(),
          messagesToSummarize: z.array(
            contextMessageSchema.extend({
              id: z.number(),
              memberId: z.number().nullable(),
            }),
          ),
          estimatedTokens: z.number(),
          summaryRequestId: z.string().nullable(),
          summarySourceRevision: z.number(),
        }),
      ),
      pendingApprovals: z.array(approvalSchema),
      openApprovals: z.array(approvalSchema),
      pendingSoulSyncs: z.array(
        z.object({
          memberId: z.number(),
          memberName: z.string(),
          accountName: z.string().nullable(),
          isHost: z.boolean(),
          soulText: z.string(),
        }),
      ),
      openTasks: z.array(taskSchema),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const sessionRows = await db.select().from(schema.sessions);
      const sessionById = new Map(sessionRows.map((row) => [row.id, row]));
      const pendingRows = await db
        .select()
        .from(schema.messages)
        .where(and(inArray(schema.messages.hostStatus, ["pending", "processing"]), isNull(schema.messages.supersededAt)))
        .orderBy(asc(schema.messages.id));

      const historyBySession = new Map<number, MessageRow[]>();
      const loadHistory = async (sessionId: number | null) => {
        if (sessionId === null) return [];
        const cached = historyBySession.get(sessionId);
        if (cached) return cached;
        const history = await loadSessionHistory(ctx, sessionId);
        historyBySession.set(sessionId, history);
        return history;
      };

      const pendingGlobalContext = await loadGlobalContext(ctx);
      const pendingLedgerAssembly =
        (await loadContextAssemblyMode(ctx)) === "ledger";
      const pending = [];
      for (const row of pendingRows) {
        if (row.hostStatus === null) continue;
        const targetModels = parseTargetModels(row.targetModels);
        const targetById = new Map<number, MemberRow>();
        for (const id of parseTargetIds(row.targetMemberIds)) {
          const resolved = resolveMember(members, id);
          if (resolved) {
            targetById.set(
              resolved.id,
              withModelSnapshot(resolved, targetModels[String(resolved.id)]),
            );
          }
        }
        const targetMembers = [...targetById.values()];
        const replies = await db
          .select({ memberId: schema.messages.memberId })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.replyToId, row.id),
              eq(schema.messages.senderType, "member"),
              isNull(schema.messages.supersededAt),
            ),
          );
        const repliedIds = new Set(
          replies
            .map((reply) => reply.memberId)
            .filter((id): id is number => id !== null),
        );
        const directRows = await db
          .select()
          .from(schema.directDispatches)
          .where(eq(schema.directDispatches.userMessageId, row.id))
          .orderBy(asc(schema.directDispatches.id));
        const directByMember = new Map(
          directRows.map((dispatch) => [dispatch.memberId, dispatch]),
        );
        const executionRows = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.userMessageId, row.id)).orderBy(asc(schema.messageExecutions.id));
        const latestExecByMember = new Map<number, ExecutionRow>();
        for (const e of executionRows) latestExecByMember.set(e.memberId, e);
        const remaining = targetMembers.filter((member) => {
          if (!isReachableSeat(member) || repliedIds.has(member.id)) {
            return false;
          }
          const exec = latestExecByMember.get(member.id);
          if (exec && (exec.revision !== (row.revision ?? 1) || ["failed","cancelled","superseded","replied"].includes(exec.status))) return false;
          const dispatch = directByMember.get(member.id);
          // Direct seats are the backend's job unless the user routed
          // them back to the manager after a failure.
          if (dispatch && dispatch.status !== "relayed") return false;
          return true;
        });
        const session =
          row.sessionId !== null ? sessionById.get(row.sessionId) : undefined;
        // 发送时存的快照优先（实际组装的那一份）；没有快照的旧消息
        // 按会话当前设置现组装。
        const messageAttachments = (
          await loadAttachmentsByMessage(ctx, [row.id], true)
        ).get(row.id) ?? [];
        let contextsByMember = parseContextSnapshot(row.contextSnapshot);
        if (contextsByMember.length === 0 && session) {
          const history = (await loadHistory(row.sessionId)).filter(
            (entry) => entry.id < row.id,
          );
          const pendingSkill = resolveSkill(await loadSkills(ctx), {
            skillId: row.skillId,
            skillAuto: row.skillId !== null ? false : true,
            matchText: row.content,
          });
          const assembleFor =
            targetMembers.length > 0 ? targetMembers : [null];
          contextsByMember = assembleFor.map((member) =>
            assembleContext(session, history, {
              ledger: pendingLedgerAssembly,
              scope: row.contextScope ?? session.contextScope,
              targetMemberId: member?.id ?? null,
              targetMemberName: member ? vendorName(member) : "",
              currentContent: row.content,
              currentSenderName: row.senderName,
              currentAttachments: messageAttachments,
              vision: member ? visionSupportOf(member) : "unknown",
              globalContext: pendingGlobalContext,
              windowTokens: member ? contextWindowOf(member) : null,
              calibrationFactor: member?.usageCalibration ?? 1,
              identity:
                member && !isImageSeat(member)
                  ? identityInjection(member, members, {
                      modelName: member.modelName,
                      sessionTitle: session.title,
                      direct: session.directMemberId === member.id,
                    })
                  : undefined,
              skill:
                member && (isClaudeSeat(member) || isImageSeat(member))
                  ? null
                  : pendingSkill,
              currentQuotes: quotesOfRow(row),
            }),
          );
        }
        const primary = contextsByMember[0];
        pending.push({
          messageId: row.id,
          sessionId: row.sessionId,
          sessionTitle: session?.title ?? DEFAULT_SESSION_TITLE,
          content: row.content,
          senderName: row.senderName,
          targetMemberNames: targetMembers.map((member) => vendorName(member)),
          targetMembers: targetMembers.map(toMember),
          remainingTargetMembers: remaining.map(toMember),
          imageRequest: targetMembers.some((member) => isImageSeat(member)),
          imageTargetMemberIds: remaining
            .filter((member) => isImageSeat(member))
            .map((member) => member.id),
          directTargets: directRows.map((dispatch) => ({
            memberId: dispatch.memberId,
            status: dispatch.status,
            error: dispatch.error,
          })),
          hostStatus: row.hostStatus,
          revision: row.revision ?? 1,
          executions: [...latestExecByMember.values()].filter((e)=>["pending","processing"].includes(e.status)).map((e)=>({ memberId: e.memberId, executionId: e.id, attempt: e.attempt, route: e.route, status: e.status, toolsEnabled: e.toolsEnabled })),
          roundKind: row.roundKind,
          toolsEnabled: row.toolsEnabled,
          toolDefinitions: row.toolsEnabled ? toolDefinitions() : [],
          skillName: row.skillName,
          createdAt: row.createdAt.toISOString(),
          contextScope: primary?.contextScope ?? row.contextScope,
          pinnedContext: primary?.pinnedContext ?? session?.pinnedContext ?? "",
          contextSummary: primary?.contextSummary ?? "",
          summaryUpToMessageId: primary?.summaryUpToMessageId ?? null,
          contextMessages: primary?.contextMessages ?? [],
          estimatedTokens: primary?.estimatedTokens ?? 0,
          assembledText: primary?.assembledText ?? row.content,
          contextsByMember,
          attachments: messageAttachments,
          imageAttachments: [
            ...new Map(
              contextsByMember
                .flatMap((entry) => entry.attachments)
                .filter((attachment) => attachment.kind === "image")
                .map((attachment) => [attachment.id, attachment]),
            ).values(),
          ],
          context: (primary?.contextMessages ?? []).map((entry) => ({
            senderName: entry.senderName,
            senderType: entry.senderType,
            content: entry.content,
            createdAt: entry.createdAt,
          })),
        });
      }

      const pendingCompactions = [];
      for (const session of sessionRows) {
        if (
          session.summaryStatus !== "pending" ||
          session.summaryRequestedUpToMessageId === null
        ) {
          continue;
        }
        const upTo = session.summaryRequestedUpToMessageId;
        const history = await loadHistory(session.id);
        const rows = history.filter(
          (entry) =>
            entry.senderType !== "system" &&
            entry.id <= upTo &&
            (session.summaryUpToMessageId === null ||
              !session.contextSummary.trim() ||
              entry.id > session.summaryUpToMessageId),
        );
        pendingCompactions.push({
          sessionId: session.id,
          sessionTitle: session.title,
          upToMessageId: upTo,
          existingSummary: session.contextSummary,
          pinnedContext: session.pinnedContext,
          messagesToSummarize: rows.map((entry) => ({
            id: entry.id,
            memberId: entry.memberId,
            senderName: entry.senderName,
            senderType: entry.senderType,
            content: entry.content,
            createdAt: entry.createdAt.toISOString(),
          })),
          estimatedTokens: rows.reduce(
            (sum, entry) => sum + messageTokens(entry),
            0,
          ),
          summaryRequestId: session.summaryRequestId ?? null,
          summarySourceRevision: session.summarySourceRevision ?? 0,
        });
      }

      const approvalRows = await db
        .select()
        .from(schema.approvals)
        .orderBy(asc(schema.approvals.id));
      const taskRows = await db
        .select()
        .from(schema.tasks)
        .where(inArray(schema.tasks.status, ["todo", "doing"]))
        .orderBy(asc(schema.tasks.id));
      return {
        pending,
        recentContext: pending[0]?.context ?? [],
        pendingCompactions,
        pendingApprovals: approvalRows
          .filter((row) => row.relayStatus === "pending")
          .map((row) => toApproval(row, members)),
        openApprovals: approvalRows
          .filter((row) => row.status === "pending")
          .map((row) => toApproval(row, members)),
        pendingSoulSyncs: members
          .filter((member) => member.soulSyncStatus === "pending")
          .map((member) => ({
            memberId: member.id,
            memberName: member.name,
            accountName: member.accountName,
            isHost: member.isHost,
            soulText: member.soulText,
          })),
        openTasks: taskRows.map((row) => toTask(row, members)),
      };
    },
  }),

  postHostMessage: defineAction({
    description:
      "供总管 agent 使用：以 Muse 总管（主持人）身份把回复发回被回复消息所在的会话（replyToMessageId 决定会话，sessionId 作校验/无回复目标时指定）。若该消息还叫了执行号或已接入外部模型且他们还没回复，队列保持 processing，remainingTargetNames 列出还差谁。不要发到用户当前打开的会话。若这条是链式流水线的一步，回复落地后空间会自动把成果发给下一步成员，不需要总管再转交。executionId 必须传 listPendingMessages 该条 pending 的 executions 里总管 memberId 对应的 executionId，只传 revision 不算数；返回 accepted:false 且带 executionId 时不要重新生成，把同一份 content 带上返回值里的 executionId 原样重试一次即可，accepted:true 才算写回成功。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      content: z.string().trim().min(1).max(8000),
      replyToMessageId: z.number().int().positive().nullable().default(null),
      sessionId: z.number().int().positive().nullable().default(null),
      executionId: z.number().int().positive().nullable().default(null),
      revision: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      accepted: z.boolean(), executionId: z.number().nullable(),
      messageId: z.number(),
      sessionId: z.number(),
      hostStatus: hostStatusSchema.nullable(),
      remainingTargetNames: z.array(z.string()),
      attachmentIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const members = await loadMembers(ctx);
      const host = members.find((member) => member.isHost);
      if (!host) throw new Error("找不到 Muse 总管座位");
      return postSeatReply(ctx, host, {
        ...args,
        sourceKey: await relayReplySourceKey(ctx, args.replyToMessageId, host.id, args.executionId),
      });
    },
  }),

  postMemberMessage: defineAction({
    description:
      "供总管 agent 使用：把一位成员的真实回复以该成员身份写回被回复消息所在的会话（链式流水线的某一步回复落地后，空间会自动把这条成果全文与图片发给下一步成员，总管不要再手动转交下一步）（memberId 指定成员，replyToMessageId 决定会话）——Muse 执行号（liangzaizhenshuai / xiaocaozhenshuai）经 Muse Hub 的回复，已接入外部模型（智谱 GLM、DeepSeek、OpenAI、Gemini，connectionStatus=connected）由总管调用其 API 得到的回复，或生图座位（OpenAI 生图 / Gemini 生图，requestKind=image）由总管调用生图 API 真实生成的图片。生图回发：images 传 [{dataBase64: 生成图片文件的 base64, filename, mimeType: image/png 等}]（最多 4 张、单张 8MB 内），图片存空间自己的存储、随消息显示可点开大图可下载，content 可留空或写一句简短说明；生图失败时不要传 images、不要伪造图片，用 content 以该成员身份如实说明失败原因。可选模型的成员回复会自动标注当次所选模型（如 GLM-5.3-Flash / GPT Image 2.6 Flare / Nano Banana 3），content 不要自己加模型名前缀。待接入（pending）成员不能用它冒充回复。被叫成员全部回复后队列自动标记 replied，remainingTargetNames 列出还差谁，attachmentIds 是这次存下的图片附件 id。executionId 必须传 listPendingMessages 该条 pending 的 executions 里该 memberId 对应的 executionId，只传 revision 不算数；返回 accepted:false 且带 executionId 时不要重新调用上游模型/执行号，把同一份内容（含 images、usage）带上返回值里的 executionId 原样重试一次即可，accepted:true 才算写回成功。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      memberId: z.number().int().positive(),
      content: z.string().trim().max(8000).default(""),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(12_000_000),
            filename: z.string().trim().max(200).default(""),
            mimeType: z.string().trim().max(120).default("image/png"),
          }),
        )
        .max(4)
        .default([]),
      replyToMessageId: z.number().int().positive().nullable().default(null),
      sessionId: z.number().int().positive().nullable().default(null),
      // 总管中转时 API 真实返回的用量/耗时/思考（有才传，没有留空，
      // 空间不编造 token 数）。
      usageInputTokens: z.number().int().min(0).nullable().default(null),
      usageOutputTokens: z.number().int().min(0).nullable().default(null),
      usageTotalTokens: z.number().int().min(0).nullable().default(null),
      durationMs: z.number().int().min(0).nullable().default(null),
      reasoningText: z.string().max(20000).default(""),
      // 工具轨迹：中转时模型自主调用工具的每一步（与直连同形状），
      // 界面在回复里可折叠查看；没调工具留空。
      toolTrace: z.array(toolStepSchema).max(24).default([]),
      executionId: z.number().int().positive().nullable().default(null),
      revision: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      accepted: z.boolean(), executionId: z.number().nullable(),
      messageId: z.number(),
      sessionId: z.number(),
      hostStatus: hostStatusSchema.nullable(),
      remainingTargetNames: z.array(z.string()),
      attachmentIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const members = await loadMembers(ctx);
      const seat = resolveMember(members, args.memberId);
      if (!seat) throw new Error("找不到这位成员，可能已被删除");
      if (!isReachableSeat(seat)) {
        throw new Error(
          `${seat.name} 还没有真实接入，不能以它的身份发回复`,
        );
      }
      if (!args.content && args.images.length === 0) {
        throw new Error("回复内容和图片不能都为空");
      }
      return postSeatReply(ctx, seat, {
        content: args.content,
        images: args.images,
        replyToMessageId: args.replyToMessageId,
        sessionId: args.sessionId,
        usage:
          args.usageInputTokens !== null ||
          args.usageOutputTokens !== null ||
          args.usageTotalTokens !== null
            ? {
                inputTokens: args.usageInputTokens,
                outputTokens: args.usageOutputTokens,
                totalTokens: args.usageTotalTokens,
              }
            : null,
        durationMs: args.durationMs,
        route: isClaudeSeat(seat) ? "hub" : "relay",
        reasoningText: args.reasoningText,
        toolTrace: args.toolTrace,
        skipCalibration: args.toolTrace.length > 0,
        executionId: args.executionId, revision: args.revision,
        sourceKey: await relayReplySourceKey(ctx, args.replyToMessageId, seat.id, args.executionId),
      });
    },
  }),

  markHandled: defineAction({
    description:
      "供总管 agent 使用：把一条待处理的用户消息标记为正在处理（processing）或已处理（handled）。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      messageId: z.number().int().positive(),
      status: z.enum(["processing", "handled"]).default("handled"),
    }),
    response: z.object({ hostStatus: hostStatusSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [current] = await db.select().from(schema.messages).where(eq(schema.messages.id, args.messageId)).limit(1);
      if (!current) throw new Error("找不到这条消息");
      if (current.hostStatus === "cancelled" || current.hostStatus === "failed") {
        return { hostStatus: current.hostStatus };
      }
      const hostStatus: "processing" | "replied" =
        args.status === "processing" ? "processing" : "replied";
      await db
        .update(schema.messages)
        .set({ hostStatus })
        .where(and(eq(schema.messages.id, args.messageId), inArray(schema.messages.hostStatus, ["pending", "processing", "replied"])));
      ctx.invalidateQueries();
      // 流水线某步队列结束却没收到回复时，靠这里判定停链。
      await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
      await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
      return { hostStatus };
    },
  }),

  uploadAttachment: defineAction({
    description:
      "上传一个消息附件（图片 png/jpg/webp/gif、pdf、txt/md/csv/json/代码等文本文件）：文件本体存空间自己的 blob 存储，文本类提取正文进上下文；单文件上限 8MB。上传后拿到附件引用，发送消息时把 id 传给 sendMessage 的 attachmentIds 绑到消息上。",
    request: z.object({
      sessionId: z.number().int().positive(),
      filename: z.string().trim().min(1, "文件名不能为空").max(200),
      mimeType: z.string().trim().max(120).default("application/octet-stream"),
      dataBase64: z.string().min(1).max(12_000_000),
    }),
    response: z.object({ attachment: attachmentSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadSession(ctx, args.sessionId);
      let bytes: Uint8Array;
      try {
        const binary = atob(args.dataBase64);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
      } catch {
        throw new Error("文件没能读进来，请重新选择");
      }
      if (bytes.length === 0) throw new Error("这个文件是空的");
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `单个文件上限 8MB，这个文件 ${(bytes.length / 1024 / 1024).toFixed(1)}MB，太大了`,
        );
      }
      // magic bytes 校验：声明的图片/PDF 必须真是那个格式，
      // SVG/HTML 等可执行内容不按图片存（防伪造类型混淆）。
      const sniffed = sniffMimeType(bytes);
      const declared = (args.mimeType || "").toLowerCase();
      if (
        declared.startsWith("image/") &&
        sniffed !== declared &&
        !(declared === "image/jpg" && sniffed === "image/jpeg")
      ) {
        throw new Error("这个文件内容和声明的图片格式对不上，已拒绝上传");
      }
      if (
        (declared === "application/pdf" ||
          args.filename.toLowerCase().endsWith(".pdf")) &&
        sniffed !== "application/pdf"
      ) {
        throw new Error("这个文件不是有效的 PDF，已拒绝上传");
      }
      const mimeType = mediaMimeOf(
        args.filename,
        sniffed ??
          (declared.startsWith("image/") || declared === "text/html"
            ? "application/octet-stream"
            : args.mimeType || "application/octet-stream"),
      );
      const kind = attachmentKind(args.filename, mimeType);
      let textContent = "";
      if (kind === "text") {
        textContent = new TextDecoder("utf-8", { fatal: false })
          .decode(bytes)
          .slice(0, MAX_EXTRACTED_TEXT_CHARS);
      } else if (
        mimeType === "application/pdf" ||
        args.filename.toLowerCase().endsWith(".pdf")
      ) {
        // PDF 正文提取进上下文；扫描件提取不到时为空，界面与组装
        // 文本都会如实标注未能提取，不假装读过。
        textContent = await extractPdfText(
          bytes,
          MAX_EXTRACTED_TEXT_CHARS,
        ).catch(() => "");
      }
      const safeName = args.filename.replace(/[^\w.\-()\u3400-\u9fff]+/g, "_");
      const blobKey = `attachments/${args.sessionId}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
      let created: typeof schema.attachments.$inferSelect | undefined;
      try {
        [created] = await db
          .insert(schema.attachments)
          .values({
            messageId: null,
          sessionId: args.sessionId,
          blobKey,
          filename: args.filename,
          mimeType,
          sizeBytes: bytes.length,
          kind,
          textContent,
            origin: "upload",
          })
          .returning();
      } catch (error) {
        await ctx.blobs.delete(blobKey).catch(() => undefined);
        throw error;
      }
      if (!created) {
        await ctx.blobs.delete(blobKey).catch(() => undefined);
        throw new Error("附件没存下来，请再试一次");
      }
      return { attachment: await toAttachment(ctx, created, false) };
    },
  }),

  getAttachmentMediaChunk: defineAction({
    description:
      "分块读取视频/音频附件的字节（base64）供消息内在线播放：客户端逐块拼回完整字节后走 MSE/Blob 播放。Mac WKWebView 里 fetch 附件 blob URL 会失败（2026-12-20 实证只剩 direct:4），action 通道是唯一可靠的取字节路径；下载链接仍保留。",
    request: z.object({
      attachmentId: z.number().int().positive(),
      offset: z.number().int().min(0).max(256_000_000),
      length: z.number().int().min(1).max(2_000_000),
    }),
    response: z.object({
      ok: z.boolean(),
      mimeType: z.string(),
      sizeBytes: z.number(),
      offset: z.number(),
      dataBase64: z.string(),
      error: z.string().nullable(),
    }),
    privileged: [privileged.blobRead],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      const mimeType = row ? mediaMimeOf(row.filename, row.mimeType) : "";
      if (
        !row ||
        (!mimeType.startsWith("video/") && !mimeType.startsWith("audio/"))
      ) {
        return {
          ok: false,
          mimeType,
          sizeBytes: row?.sizeBytes ?? 0,
          offset: args.offset,
          dataBase64: "",
          error: "这个附件不是可在线播放的视频/音频",
        };
      }
      if (row.sizeBytes > 64 * 1024 * 1024) {
        return {
          ok: false,
          mimeType,
          sizeBytes: row.sizeBytes,
          offset: args.offset,
          dataBase64: "",
          error: "文件超过 64MB，在线播放不拼字节，请下载查看",
        };
      }
      if (args.offset >= row.sizeBytes) {
        return {
          ok: false,
          mimeType,
          sizeBytes: row.sizeBytes,
          offset: args.offset,
          dataBase64: "",
          error: "读取位置超出文件大小",
        };
      }
      try {
        const result = await ctx.executePrivileged(privileged.blobRead, {
          spaceDir: ctx.spaceDir,
          blobKey: row.blobKey,
          expectedSize: row.sizeBytes,
          expectedMtimeMs: row.createdAt ? row.createdAt.getTime() : 0,
          maxBytes: 2_000_000,
          offset: args.offset,
          length: args.length,
        });
        if (!result.ok || !result.dataBase64) {
          return {
            ok: false,
            mimeType,
            sizeBytes: row.sizeBytes,
            offset: args.offset,
            dataBase64: "",
            error: result.error ?? "没能读到附件字节",
          };
        }
        return {
          ok: true,
          mimeType,
          sizeBytes: result.totalSizeBytes || row.sizeBytes,
          offset: args.offset,
          dataBase64: result.dataBase64,
          error: null,
        };
      } catch (error) {
        return {
          ok: false,
          mimeType,
          sizeBytes: row.sizeBytes,
          offset: args.offset,
          dataBase64: "",
          error:
            error instanceof Error ? error.message.slice(0, 200) : "读取失败",
        };
      }
    },
  }),

  prepareHubStreamTest: defineAction({
    description:
      "Hub 直链流式播放小范围测试：把单个视频附件（空间侧 ≤64MB）同步到自托管 Hub 媒体库（已同步过不重复上传），签发 60 秒短时效下载票据，返回播放器可直接 Range 边下边播的直链。默认播放链不变，只有用户点「Hub 直链测试」才调用；管理员凭证不下发前端，票据过期失效。Hub 服务端上传上限目前硬编码 10MB（无配置项），未在服务器调大时超过 10MB 的视频会收到 Hub 的 413 并如实报错。",
    request: z.object({
      attachmentId: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
      streamUrl: z.string(),
      expiresInSeconds: z.number(),
      syncedNow: z.boolean(),
      sizeBytes: z.number(),
      error: z.string().nullable(),
    }),
    privileged: [
      privileged.hubHttp,
      privileged.secretCrypto,
      privileged.hubUpload,
      privileged.hubMediaDownload,
    ],
    async handler(ctx, args) {
      const fail = (error: string, sizeBytes = 0) => ({
        ok: false,
        streamUrl: "",
        expiresInSeconds: 0,
        syncedNow: false,
        sizeBytes,
        error,
      });
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      if (!row) return fail("找不到这个附件");
      const mimeType = mediaMimeOf(row.filename, row.mimeType);
      if (!mimeType.startsWith("video/")) {
        return fail("直链测试只对视频附件开放", row.sizeBytes);
      }
      if (row.sizeBytes > HUB_UPLOAD_MAX_BYTES) {
        return fail(
          `这个视频 ${(row.sizeBytes / 1024 / 1024).toFixed(1)}MB，超过空间侧同步上限 64MB，同步不了直链测试`,
          row.sizeBytes,
        );
      }
      const config = await loadHubConfig(ctx);
      if (!hubConfigured(config) || !config) {
        return fail("还没有完成 Hub 直连设置，先在指挥台连上 Hub", row.sizeBytes);
      }
      try {
        const map = await loadHubStreamTestMap(ctx);
        const existing = map[String(row.id)];
        let fileId =
          existing && existing.sizeBytes === row.sizeBytes
            ? existing.fileId
            : "";
        let syncedNow = false;
        if (!fileId) {
          // blob 引用上传：base64 载荷过特权传输层上限会
          // ECONNRESET（3MB 文件实证），handler 直接读文件。
          fileId = await uploadHubMedia(ctx, {
            filename: row.filename,
            mimeType,
            blobRef: {
              spaceDir: ctx.spaceDir,
              blobKey: row.blobKey,
              expectedSize: row.sizeBytes,
              expectedMtimeMs: row.createdAt ? row.createdAt.getTime() : 0,
            },
          });
          syncedNow = true;
          await saveHubStreamTestEntry(ctx, row.id, {
            fileId,
            filename: row.filename,
            sizeBytes: row.sizeBytes,
            syncedAt: Date.now(),
          });
        }
        const { ticket, expiresInSeconds } =
          await mintHubDownloadTicket(ctx);
        return {
          ok: true,
          streamUrl: hubMediaTicketUrl(config, fileId, ticket),
          expiresInSeconds,
          syncedNow,
          sizeBytes: row.sizeBytes,
          error: null,
        };
      } catch (error) {
        return fail(
          error instanceof Error
            ? error.message.slice(0, 300)
            : "Hub 直链准备失败",
          row.sizeBytes,
        );
      }
    },
  }),

  probeHubStreamTest: defineAction({
    description:
      "只读实证 Hub 直链播放通路（不派发、不烧额度）：对已同步到 Hub 的测试视频做三路探针——无票据 Range 请求应被拒（401）、带 60 秒下载票据的头部 Range 与尾部 Range 应返回 206 与 Content-Range，并报告 CORS 头。返回结果不含票据与直链。先对该视频点一次「Hub 直链测试」完成同步再探针。",
    request: z.object({
      attachmentId: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
      filename: z.string(),
      sizeBytes: z.number(),
      noTicketStatus: z.number(),
      headRangeStatus: z.number(),
      headContentRange: z.string(),
      headAcceptRanges: z.string(),
      headContentType: z.string(),
      headCacheControl: z.string(),
      headAccessControlAllowOrigin: z.string(),
      headBytesRead: z.number(),
      tailRangeStatus: z.number(),
      tailContentRange: z.string(),
      ticketExpiresInSeconds: z.number(),
      error: z.string().nullable(),
    }),
    privileged: [
      privileged.hubHttp,
      privileged.secretCrypto,
      privileged.hubMediaProbe,
    ],
    async handler(ctx, args) {
      const blank = {
        ok: false,
        filename: "",
        sizeBytes: 0,
        noTicketStatus: 0,
        headRangeStatus: 0,
        headContentRange: "",
        headAcceptRanges: "",
        headContentType: "",
        headCacheControl: "",
        headAccessControlAllowOrigin: "",
        headBytesRead: 0,
        tailRangeStatus: 0,
        tailContentRange: "",
        ticketExpiresInSeconds: 0,
        error: null as string | null,
      };
      const map = await loadHubStreamTestMap(ctx);
      const entry = map[String(args.attachmentId)];
      if (!entry) {
        return {
          ...blank,
          error: "这个视频还没同步到 Hub，先点一次「Hub 直链测试」",
        };
      }
      const config = await loadHubConfig(ctx);
      if (!hubConfigured(config) || !config) {
        return { ...blank, error: "还没有完成 Hub 直连设置" };
      }
      try {
        const allowedHost = new URL(config.baseUrl).hostname;
        const bareUrl = `${config.baseUrl.replace(/\/+$/, "")}/api/media/${encodeURIComponent(entry.fileId)}`;
        const { ticket, expiresInSeconds } =
          await mintHubDownloadTicket(ctx);
        const ticketUrl = hubMediaTicketUrl(config, entry.fileId, ticket);
        const tailStart = Math.max(0, entry.sizeBytes - 1024);
        const [noTicket, head, tail] = await Promise.all([
          ctx.executePrivileged(privileged.hubMediaProbe, {
            url: bareUrl,
            allowedHost,
            range: "bytes=0-1023",
            origin: null,
          }),
          ctx.executePrivileged(privileged.hubMediaProbe, {
            url: ticketUrl,
            allowedHost,
            range: "bytes=0-1023",
            origin: "https://probe.invalid",
          }),
          ctx.executePrivileged(privileged.hubMediaProbe, {
            url: ticketUrl,
            allowedHost,
            range: `bytes=${tailStart}-`,
            origin: null,
          }),
        ]);
        return {
          ok:
            noTicket.status === 401 &&
            head.status === 206 &&
            tail.status === 206,
          filename: entry.filename,
          sizeBytes: entry.sizeBytes,
          noTicketStatus: noTicket.status,
          headRangeStatus: head.status,
          headContentRange: head.contentRange,
          headAcceptRanges: head.acceptRanges,
          headContentType: head.contentType,
          headCacheControl: head.cacheControl,
          headAccessControlAllowOrigin: head.accessControlAllowOrigin,
          headBytesRead: head.bytesRead,
          tailRangeStatus: tail.status,
          tailContentRange: tail.contentRange,
          ticketExpiresInSeconds: expiresInSeconds,
          error: null,
        };
      } catch (error) {
        return {
          ...blank,
          filename: entry.filename,
          sizeBytes: entry.sizeBytes,
          error:
            error instanceof Error
              ? error.message.slice(0, 300)
              : "探针失败",
        };
      }
    },
  }),

  getAttachmentPoster: defineAction({
    description:
      "读取视频附件首帧海报的 JPEG 字节（base64）：客户端拼成 data URL 直接展示，不依赖 blob URL 图片加载，Mac 端打开即见首帧缩略图而不是黑屏。没有海报时 ok=false。",
    request: z.object({
      attachmentId: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
      dataBase64: z.string(),
      error: z.string().nullable(),
    }),
    privileged: [privileged.blobRead],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      if (!row?.posterBlobKey) {
        return { ok: false, dataBase64: "", error: "这个视频还没有首帧海报" };
      }
      try {
        const result = await ctx.executePrivileged(privileged.blobRead, {
          spaceDir: ctx.spaceDir,
          blobKey: row.posterBlobKey,
          expectedSize: 0,
          expectedMtimeMs: 0,
          maxBytes: 2 * 1024 * 1024,
          offset: 0,
          length: 0,
        });
        if (!result.ok || !result.dataBase64) {
          return {
            ok: false,
            dataBase64: "",
            error: result.error ?? "没能读到海报字节",
          };
        }
        return { ok: true, dataBase64: result.dataBase64, error: null };
      } catch (error) {
        return {
          ok: false,
          dataBase64: "",
          error:
            error instanceof Error ? error.message.slice(0, 200) : "读取失败",
        };
      }
    },
  }),

  saveAttachmentPoster: defineAction({
    description:
      "保存视频附件的首帧海报（客户端成功解码一帧后回存的 JPEG）：存进空间 blob 并绑到附件上，之后所有端打开即见首帧缩略图、点播即播（Muse 原生效果），不必等视频本体下载解码。已有海报时幂等返回现有海报，不覆盖。",
    request: z.object({
      attachmentId: z.number().int().positive(),
      dataBase64: z.string().min(1).max(2_800_000),
    }),
    response: z.object({ posterUrl: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      if (!row) throw new Error("找不到这个附件");
      const ext = row.filename.split(".").pop()?.toLowerCase() ?? "";
      if (
        !row.mimeType.startsWith("video/") &&
        !["mp4", "mov", "webm", "m4v"].includes(ext)
      ) {
        throw new Error("只有视频附件需要首帧海报");
      }
      if (row.posterBlobKey) {
        return { posterUrl: await ctx.blobs.getUrl(row.posterBlobKey) };
      }
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(args.dataBase64);
      } catch {
        throw new Error("海报图没能读进来");
      }
      // JPEG magic 校验：FFD8 开头、FFD9 结尾，防伪造类型混淆。
      if (
        bytes.length < 1024 ||
        bytes.length > 2 * 1024 * 1024 ||
        bytes[0] !== 0xff ||
        bytes[1] !== 0xd8 ||
        bytes[bytes.length - 2] !== 0xff ||
        bytes[bytes.length - 1] !== 0xd9
      ) {
        throw new Error("海报图格式不对，已拒绝保存");
      }
      const posterBlobKey = `attachments/${row.sessionId ?? 0}/poster-${row.id}-${Math.random().toString(36).slice(2, 10)}.jpg`;
      await ctx.blobs.put(posterBlobKey, bytes, {
        contentType: "image/jpeg",
      });
      const claimed = await db
        .update(schema.attachments)
        .set({ posterBlobKey })
        .where(
          and(
            eq(schema.attachments.id, row.id),
            isNull(schema.attachments.posterBlobKey),
          ),
        )
        .returning({ id: schema.attachments.id });
      if (claimed.length === 0) {
        // 并发另一端先存好了：删掉自己这份，返回已有的。
        await ctx.blobs.delete(posterBlobKey).catch(() => undefined);
        const [fresh] = await db
          .select()
          .from(schema.attachments)
          .where(eq(schema.attachments.id, row.id))
          .limit(1);
        return {
          posterUrl: fresh?.posterBlobKey
            ? await ctx.blobs.getUrl(fresh.posterBlobKey)
            : "",
        };
      }
      return { posterUrl: await ctx.blobs.getUrl(posterBlobKey) };
    },
  }),

  backfillKnownVideoPosters: defineAction({
    description:
      "给两条既有视频（xiaoli-dynamic-test.mp4 / xiaoli-d1.mp4）补存首帧海报：按文件名+字节数精确匹配、已有海报跳过，幂等可重复调用。提交后自动跑一次，让首次打开即见首帧缩略图；新视频海报由客户端截帧回存。",
    request: z.object({}),
    response: z.object({
      saved: z.number(),
      skipped: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      let saved = 0;
      let skipped = 0;
      for (const poster of KNOWN_VIDEO_POSTERS) {
        const [row] = await db
          .select()
          .from(schema.attachments)
          .where(
            and(
              eq(schema.attachments.filename, poster.filename),
              eq(schema.attachments.sizeBytes, poster.sizeBytes),
            ),
          )
          .limit(1);
        if (!row || row.posterBlobKey) {
          skipped += 1;
          continue;
        }
        const bytes = base64ToBytes(poster.dataBase64);
        const posterBlobKey = `attachments/${row.sessionId ?? 0}/poster-${row.id}-${Math.random().toString(36).slice(2, 10)}.jpg`;
        await ctx.blobs.put(posterBlobKey, bytes, {
          contentType: "image/jpeg",
        });
        const claimed = await db
          .update(schema.attachments)
          .set({ posterBlobKey })
          .where(
            and(
              eq(schema.attachments.id, row.id),
              isNull(schema.attachments.posterBlobKey),
            ),
          )
          .returning({ id: schema.attachments.id });
        if (claimed.length === 0) {
          await ctx.blobs.delete(posterBlobKey).catch(() => undefined);
          skipped += 1;
        } else {
          saved += 1;
        }
      }
      return { saved, skipped };
    },
  }),

  deleteAttachment: defineAction({
    description:
      "删除一个还没发送的附件（输入框里移除附件卡片时调用）；已随消息发出的附件不能删。",
    request: z.object({ attachmentId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [row] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      if (!row) return { ok: true };
      if (row.messageId !== null) {
        throw new Error("已发送的附件不能删除");
      }
      const deleted = await db
        .delete(schema.attachments)
        .where(
          and(
            eq(schema.attachments.id, row.id),
            isNull(schema.attachments.messageId),
          ),
        )
        .returning({ id: schema.attachments.id });
      if (deleted.length === 0) {
        throw new Error("已发送的附件不能删除");
      }
      await deleteBlobIfUnreferenced(ctx, row.blobKey);
      return { ok: true };
    },
  }),

  updateSessionContextSettings: defineAction({
    description:
      "更新一个会话的上下文管理设置（只改传了的字段）：pinnedContext 置顶背景（永远随外部 API 调用发送、压缩不丢）、contextScope 发送范围（full 完整会话 / member 仅与该成员相关 / question 仅当前问题，按会话记住）、warnTokens 用量提醒阈值、compactTokens 建议压缩阈值（均为估算 token，压缩阈值须大于提醒阈值）。",
    request: z.object({
      sessionId: z.number().int().positive(),
      pinnedContext: z.string().max(8000).optional(),
      contextScope: contextScopeSchema.optional(),
      warnTokens: z.number().int().min(5000).max(500000).optional(),
      compactTokens: z.number().int().min(10000).max(1000000).optional(),
    }),
    response: z.object({ context: contextInfoSchema }),
    async handler(ctx, args) {
      const session = await loadSession(ctx, args.sessionId);
      const warnTokens = args.warnTokens ?? session.contextWarnTokens;
      const compactTokens = args.compactTokens ?? session.contextCompactTokens;
      if (compactTokens <= warnTokens) {
        throw new Error("压缩阈值要大于提醒阈值");
      }
      await ctx
        .db<typeof schema>()
        .update(schema.sessions)
        .set({
          ...(args.pinnedContext !== undefined
            ? { pinnedContext: args.pinnedContext }
            : {}),
          ...(args.contextScope !== undefined
            ? { contextScope: args.contextScope }
            : {}),
          contextWarnTokens: warnTokens,
          contextCompactTokens: compactTokens,
          updatedAt: new Date(),
        })
        .where(eq(schema.sessions.id, session.id));
      const updated = await loadSession(ctx, session.id);
      const history = await loadSessionHistory(ctx, session.id);
      ctx.invalidateQueries();
      return {
        context: contextInfoOf(updated, history, {
          globalContext: await loadGlobalContext(ctx),
          members: await loadMembers(ctx),
          summaryVersion: await latestSummaryVersion(ctx, updated.id),
          assemblyMode: await loadContextAssemblyMode(ctx),
        }),
      };
    },
  }),

  requestContextCompaction: defineAction({
    description:
      "请求压缩一个会话的早期上下文：保留最近原文（约三分之一、6–20 条），更早的消息请总管生成摘要（保留结论、决定、关键数据与未决问题）后用 saveContextSummary 写回；摘要生成前发送仍用完整原文，原始消息永远保留在界面里。消息太少（不超过 6 条）时报错说明还不需要压缩。",
    request: z.object({ sessionId: z.number().int().positive() }),
    response: z.object({
      status: z.literal("pending"),
      upToMessageId: z.number(),
      messageCount: z.number(),
      keptCount: z.number(),
      estimatedTokens: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      status: "pending";
      upToMessageId: number;
      messageCount: number;
      keptCount: number;
      estimatedTokens: number;
    }> {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const history = await loadSessionHistory(ctx, session.id);
      const cutoff = compactionCutoff(session, history, "manual");
      if (!cutoff) {
        throw new Error("这个会话还很短，不需要压缩；聊长了再压也不迟");
      }
      await db
        .update(schema.sessions)
        .set({
          summaryStatus: "pending",
          summaryRequestedUpToMessageId: cutoff.upToMessageId,
          summaryRequestedAt: new Date(),
          summaryRequestId: `summary:${session.id}:${cutoff.upToMessageId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          summarySourceRevision: (session.summarySourceRevision ?? 0) + 1,
          updatedAt: new Date(),
        })
        .where(eq(schema.sessions.id, session.id));
      const estimatedTokens = cutoff.rows.reduce(
        (sum, row) => sum + messageTokens(row),
        0,
      );
      await notifyConsole(
        ctx,
        `AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）会话「${session.title}」（sessionId: ${session.id}）的用户点了「压缩上下文」。请用 listPendingMessages 读取 pendingCompactions 里该会话要压缩的 ${cutoff.rows.length} 条消息原文与已有摘要，增量更新摘要：${STRUCTURED_SUMMARY_INSTRUCTION}丢弃寒暄与已被推翻的中间过程，不要编造原文没有的内容，也不要重复置顶背景与全局圆桌背景（都会单独发送）。生成后调用 saveContextSummary（sessionId 传 ${session.id}，summary 传摘要全文，upToMessageId 传 ${cutoff.upToMessageId}）写回。原始消息不会被删，压缩只影响之后发给外部模型的上下文（摘要 + 最近原文 + 新问题原文）。`,
        `roundtable-compact-${session.id}-${cutoff.upToMessageId}-${Date.now()}`,
      );
      ctx.invalidateQueries();
      return {
        status: "pending",
        upToMessageId: cutoff.upToMessageId,
        messageCount: cutoff.rows.length,
        keptCount: cutoff.keptCount,
        estimatedTokens,
      };
    },
  }),

  saveContextSummary: defineAction({
    description:
      "写回一个会话的上下文压缩摘要（供总管生成后调用，用户手动编辑摘要也走这里，source 传 manual）：summary 为摘要全文（总管生成时用结构化五段：结论/决定/关键数据/未决问题/原文锚点，增量合并已有摘要），upToMessageId 为它覆盖到的消息 id（不传则沿用现有覆盖点）；每次写回落一个版本，可用 listSummaryVersions 查看、rollbackSummaryVersion 回滚。之后发给模型的上下文 = 全局圆桌背景 + 置顶背景 + 这份摘要 + 回读/索引 + 覆盖点之后原文 + 新问题原文。摘要不能为空，清除请用 clearContextSummary。",
    request: z.object({
      sessionId: z.number().int().positive(),
      summary: z.string().trim().min(1, "摘要不能为空").max(20000),
      upToMessageId: z.number().int().positive().nullable().default(null),
      source: z.enum(["manager", "manual"]).default("manager"),
      summaryRequestId: z.string().max(160).nullable().default(null),
      summarySourceRevision: z.number().int().min(0).nullable().default(null),
    }),
    response: z.object({
      context: contextInfoSchema,
      version: z.number().default(0),
      structured: z.boolean().default(false),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const upTo = args.upToMessageId ?? session.summaryUpToMessageId;
      if (upTo === null) {
        throw new Error("还没有压缩覆盖点：先点一次「压缩上下文」生成摘要，再编辑它");
      }
      const [covered] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.id, upTo),
            eq(schema.messages.sessionId, session.id),
          ),
        )
        .limit(1);
      if (!covered) {
        throw new Error("摘要覆盖的那条消息不在这个会话里");
      }
      if (args.source === "manager") {
        if (session.summaryRequestId) {
          if (args.summaryRequestId !== session.summaryRequestId || (args.summarySourceRevision !== null && args.summarySourceRevision !== (session.summarySourceRevision ?? 0)) || upTo !== session.summaryRequestedUpToMessageId) {
            throw new Error("这份摘要对应的是旧的压缩请求，已被更新的请求/手动编辑取代，未覆盖当前摘要。");
          }
        } else if (session.summaryUpToMessageId !== null && upTo < session.summaryUpToMessageId) {
          throw new Error("这份摘要覆盖点早于当前摘要，已拒绝旧摘要覆盖新摘要。");
        }
      }
      const [latestV] = await db.select({ version: schema.summaryVersions.version }).from(schema.summaryVersions).where(eq(schema.summaryVersions.sessionId, session.id)).orderBy(desc(schema.summaryVersions.version)).limit(1);
      const version = (latestV?.version ?? 0) + 1;
      await db.batch([
        db.insert(schema.summaryVersions).values({ sessionId: session.id, version, summary: args.summary, upToMessageId: upTo, source: args.source, requestId: args.summaryRequestId, sourceRevision: args.summarySourceRevision ?? session.summarySourceRevision ?? 0 }),
        db.update(schema.sessions).set({
          contextSummary: args.summary, summaryUpToMessageId: upTo, summaryUpdatedAt: new Date(),
          summaryStatus: "ready", summaryRequestedUpToMessageId: null, summaryRequestedAt: null,
          summaryRequestId: null,
          summarySourceRevision: args.source === "manual" ? (session.summarySourceRevision ?? 0) + 1 : (session.summarySourceRevision ?? 0),
          updatedAt: new Date(),
        }).where(eq(schema.sessions.id, session.id)),
      ]);
      const updated = await loadSession(ctx, session.id);
      const history = await loadSessionHistory(ctx, session.id);
      ctx.invalidateQueries();
      return {
        context: contextInfoOf(updated, history, {
          globalContext: await loadGlobalContext(ctx),
          members: await loadMembers(ctx),
          summaryVersion: version,
          assemblyMode: await loadContextAssemblyMode(ctx),
        }),
        version,
        structured: isStructuredSummary(args.summary),
      };
    },
  }),

  clearContextSummary: defineAction({
    description:
      "清除一个会话的上下文压缩摘要，恢复全量原文上下文（置顶背景保留，原始消息本来就一直在）。",
    request: z.object({ sessionId: z.number().int().positive() }),
    response: z.object({ context: contextInfoSchema }),
    async handler(ctx, args) {
      const session = await loadSession(ctx, args.sessionId);
      await ctx
        .db<typeof schema>()
        .update(schema.sessions)
        .set({
          contextSummary: "",
          summaryUpToMessageId: null,
          summaryUpdatedAt: null,
          summaryStatus: "none",
          summaryRequestedUpToMessageId: null,
          summaryRequestedAt: null,
          summaryRequestId: null,
          summarySourceRevision: (session.summarySourceRevision ?? 0) + 1,
          updatedAt: new Date(),
        })
        .where(eq(schema.sessions.id, session.id));
      const updated = await loadSession(ctx, session.id);
      const history = await loadSessionHistory(ctx, session.id);
      ctx.invalidateQueries();
      return {
        context: contextInfoOf(updated, history, {
          globalContext: await loadGlobalContext(ctx),
          members: await loadMembers(ctx),
          summaryVersion: 0,
          assemblyMode: await loadContextAssemblyMode(ctx),
        }),
      };
    },
  }),

  updateGlobalContext: defineAction({
    description:
      "更新全局「圆桌背景」（类似 CLAUDE.md）：跨所有会话自动注入每一次上下文组装（全局背景 → 置顶背景 → 摘要 → 原文 → 问题），新会话不用手动搬背景。传空字符串清除。只影响之后发送的组装，不改历史消息。",
    request: z.object({ text: z.string().max(8000) }),
    response: z.object({
      text: z.string(),
      updatedAt: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const now = new Date();
      await db
        .insert(schema.globalContext)
        .values({ id: 1, text: args.text, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.globalContext.id,
          set: { text: args.text, updatedAt: now },
        });
      ctx.invalidateQueries();
      return { text: args.text, updatedAt: now.toISOString() };
    },
  }),

  listSummaryVersions: defineAction({
    description:
      "列出一个会话压缩摘要的版本历史（新到旧）：版本号、覆盖点、来源（manager 总管生成/manual 手改/rollback 回滚/existing 迁移前已有）、字数与预览。当前生效的是会话当前摘要，回滚用 rollbackSummaryVersion。",
    request: z.object({ sessionId: z.number().int().positive() }),
    response: z.object({
      versions: z.array(
        z.object({
          id: z.number(),
          version: z.number(),
          upToMessageId: z.number(),
          source: z.string(),
          chars: z.number(),
          structured: z.boolean(),
          preview: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await loadSession(ctx, args.sessionId);
      const rows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.summaryVersions)
        .where(eq(schema.summaryVersions.sessionId, args.sessionId))
        .orderBy(desc(schema.summaryVersions.version))
        .limit(30);
      return {
        versions: rows.map((row) => ({
          id: row.id,
          version: row.version,
          upToMessageId: row.upToMessageId,
          source: row.source,
          chars: row.summary.length,
          structured: isStructuredSummary(row.summary),
          preview: row.summary.replace(/\s+/g, " ").slice(0, 120),
          createdAt: row.createdAt.toISOString(),
        })),
      };
    },
  }),

  rollbackSummaryVersion: defineAction({
    description:
      "把一个会话的压缩摘要回滚到某个历史版本（versionId 来自 listSummaryVersions）：该版摘要与覆盖点重新生效，并落一个 source=rollback 的新版本记录这次回滚，历史不丢。",
    request: z.object({
      sessionId: z.number().int().positive(),
      versionId: z.number().int().positive(),
    }),
    response: z.object({
      context: contextInfoSchema,
      version: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const [target] = await db
        .select()
        .from(schema.summaryVersions)
        .where(
          and(
            eq(schema.summaryVersions.id, args.versionId),
            eq(schema.summaryVersions.sessionId, session.id),
          ),
        )
        .limit(1);
      if (!target) throw new Error("找不到这个摘要版本");
      const [latestV] = await db.select({ version: schema.summaryVersions.version }).from(schema.summaryVersions).where(eq(schema.summaryVersions.sessionId, session.id)).orderBy(desc(schema.summaryVersions.version)).limit(1);
      const version = (latestV?.version ?? 0) + 1;
      await db.batch([
        db.insert(schema.summaryVersions).values({ sessionId: session.id, version, summary: target.summary, upToMessageId: target.upToMessageId, source: "rollback", sourceRevision: (session.summarySourceRevision ?? 0) + 1 }),
        db.update(schema.sessions).set({
          contextSummary: target.summary, summaryUpToMessageId: target.upToMessageId, summaryUpdatedAt: new Date(),
          summaryStatus: "ready", summaryRequestedUpToMessageId: null, summaryRequestedAt: null,
          summaryRequestId: null, summarySourceRevision: (session.summarySourceRevision ?? 0) + 1, updatedAt: new Date(),
        }).where(eq(schema.sessions.id, session.id)),
      ]);
      const updated = await loadSession(ctx, session.id);
      const history = await loadSessionHistory(ctx, session.id);
      ctx.invalidateQueries();
      return {
        context: contextInfoOf(updated, history, {
          globalContext: await loadGlobalContext(ctx),
          members: await loadMembers(ctx),
          summaryVersion: version,
          assemblyMode: await loadContextAssemblyMode(ctx),
        }),
        version,
      };
    },
  }),

  setRecallMessages: defineAction({
    description:
      "管理一个会话待回读的旧消息：mode=add 把 messageIds 钉入（下一次发送组装时把这些旧消息原文补进上下文，发送后自动清空）、remove 取消钉入、clear 全部清空。模型回复里写 [[回读:#id]] 也会走同一机制。",
    request: z.object({
      sessionId: z.number().int().positive(),
      messageIds: z.array(z.number().int().positive()).max(8).default([]),
      mode: z.enum(["add", "remove", "clear"]).default("add"),
    }),
    response: z.object({ recallMessageIds: z.array(z.number()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      let next: number[];
      if (args.mode === "clear") {
        next = [];
      } else if (args.mode === "remove") {
        next = parseRecallIds(session.recallMessageIds).filter(
          (id) => !args.messageIds.includes(id),
        );
      } else {
        const valid = await db
          .select({ id: schema.messages.id })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.sessionId, session.id),
              inArray(schema.messages.id, args.messageIds),
              isNull(schema.messages.supersededAt),
            ),
          );
        if (valid.length === 0) {
          throw new Error("要钉入的消息不在这个会话里");
        }
        next = [
          ...new Set([
            ...parseRecallIds(session.recallMessageIds),
            ...valid.map((row) => row.id),
          ]),
        ].slice(-8); // 超上限保留最新，不静默丢新钉入
      }
      await db
        .update(schema.sessions)
        .set({ recallMessageIds: JSON.stringify(next), updatedAt: new Date() })
        .where(eq(schema.sessions.id, session.id));
      ctx.invalidateQueries();
      return { recallMessageIds: next };
    },
  }),

  enqueueSend: defineAction({
    description:
      "把一条消息排进服务端发送队列（等待生成时排下一条）：存在服务端、跨设备可见，本会话这轮回复齐了由后台同步自动按顺序发出，关页面也不丢。targetMemberIds 为排队时选的回复者（空 = 默认总管，@指定写在正文里照常生效）。chainMode 与 sendMessage 同义（auto 自动识别接力/并行，relay/parallel 为用户手动纠正），排队发出时照此判定。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      sessionId: z.number().int().positive(),
      content: z.string().trim().min(1, "先写点什么再排队").max(4000),
      targetMemberIds: z.array(z.number().int().positive()).max(20).default([]),
      chainMode: z.enum(["auto", "relay", "parallel"]).default("auto"),
      skillId: z.number().int().positive().nullable().default(null),
      skillAuto: z.boolean().default(true),
      quotes: z.array(quoteRefSchema).max(MAX_QUOTES).default([]),
      clientRequestKey: z.string().trim().max(120).default(""),
    }),
    response: z.object({ id: z.number(), sessionId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const queueHash = requestHashOf({ sessionId: session.id, content: args.content, targetMemberIds: args.targetMemberIds, chainMode: args.chainMode, skillId: args.skillId, skillAuto: args.skillAuto, quotes: args.quotes });
      if (args.clientRequestKey) {
        const [existingQ] = await db.select().from(schema.queuedSends).where(and(eq(schema.queuedSends.sessionId, session.id), eq(schema.queuedSends.clientRequestKey, args.clientRequestKey))).limit(1);
        if (existingQ) {
          if (existingQ.requestHash && existingQ.requestHash !== queueHash) throw new Error("这个排队请求键已用于不同内容，未重复排队。");
          return { id: existingQ.id, sessionId: session.id };
        }
      }
      let created: typeof schema.queuedSends.$inferSelect | undefined;
      try {
        [created] = await db
          .insert(schema.queuedSends)
          .values({
            sessionId: session.id,
            content: args.content,
            targetMemberIds: JSON.stringify(args.targetMemberIds),
            chainMode: args.chainMode,
            skillId: args.skillId,
            skillAuto: args.skillAuto,
            quotesJson:
              args.quotes.length > 0 ? JSON.stringify(args.quotes) : "",
            clientRequestKey: args.clientRequestKey || null,
            requestHash: queueHash,
            status: "pending",
          })
          .returning();
      } catch (error) {
        // 并发同 clientRequestKey：唯一索引是幂等最终裁决者。
        // 回查到同内容返回已有 id，不同内容仍拒绝。
        const message = error instanceof Error ? error.message : String(error);
        if (args.clientRequestKey && message.includes("UNIQUE constraint failed")) {
          const [raced] = await db.select().from(schema.queuedSends).where(and(eq(schema.queuedSends.sessionId, session.id), eq(schema.queuedSends.clientRequestKey, args.clientRequestKey))).limit(1);
          if (raced) {
            if (raced.requestHash && raced.requestHash !== queueHash) throw new Error("这个排队请求键已用于不同内容，未重复排队。");
            return { id: raced.id, sessionId: session.id };
          }
        }
        throw error;
      }
      if (!created) throw new Error("排队没存上，请再试一次");
      ctx.invalidateQueries();
      // 若这轮其实已经回复齐了，立刻尝试发出，不用等下一轮同步。
      void flushQueuedSends(ctx).catch(backgroundError("排队发送发出", undefined));
      return { id: created.id, sessionId: session.id };
    },
  }),

  cancelQueuedSend: defineAction({
    description: "取消一条服务端排队发送（pending/failed 可取消，已发出的不能撤回）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.queuedSends)
        .where(eq(schema.queuedSends.id, args.id))
        .limit(1);
      if (!row) throw new Error("找不到这条排队消息");
      if (row.status === "sent" || row.status === "sending") {
        throw new Error("这条已经发出去了，不能取消");
      }
      // CAS：只取消仍 pending/failed 的行。检查与更新之间若后台
      // 已认领发出（sending/sent），这里不覆盖，明确报已发出。
      const cancelled = await db
        .update(schema.queuedSends)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(schema.queuedSends.id, args.id),
            inArray(schema.queuedSends.status, ["pending", "failed"]),
          ),
        )
        .returning({ id: schema.queuedSends.id });
      if (cancelled.length === 0) {
        throw new Error("这条已经发出去了，不能取消");
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  stopChain: defineAction({
    description:
      "停止一条正在执行的链式流水线：取消当前步的等待（直连取消后即使 API 返回也不写回、Hub 不再拉回、中转移出队列），后面的步骤不再自动执行。已完成的步骤成果保留在会话里。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({ chainId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const loaded = await loadChain(ctx, args.chainId);
      if (!loaded) throw new Error("找不到这条流水线");
      const { chain, steps } = loaded;
      if (chain.status !== "running" && chain.status !== "failed") {
        throw new Error("这条流水线已经结束，不用再停");
      }
      const now = new Date();
      // 当前组（并行步可能多位）全部取消等待。
      const currentRows = steps.filter(
        (step) => step.stepIndex === chain.currentStep,
      );
      const current = currentRows[0];
      for (const row of currentRows) {
        if (!row.userMessageId) continue;
        await db
          .update(schema.directDispatches)
          .set({ status: "cancelled", error: "流水线已停止", updatedAt: now })
          .where(
            and(
              eq(schema.directDispatches.userMessageId, row.userMessageId),
              inArray(schema.directDispatches.status, ["pending", "processing"]),
            ),
          );
        await db
          .update(schema.hubDispatches)
          .set({ status: "failed", error: "流水线已停止", updatedAt: now })
          .where(
            and(
              eq(schema.hubDispatches.userMessageId, row.userMessageId),
              inArray(schema.hubDispatches.status, ["pending", "processing"]),
            // 已被同步认领绑定回复的行不取消：回复正在入库，
            // 取消会丢回复且认领 id 堵住其他派发。
            isNull(schema.hubDispatches.hubReplyMessageId),
            ),
          );
        const [userMessage] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, row.userMessageId))
          .limit(1);
        if (
          userMessage &&
          (userMessage.hostStatus === "pending" ||
            userMessage.hostStatus === "processing")
        ) {
          await db
            .update(schema.messages)
            .set({ hostStatus: "failed" })
            .where(eq(schema.messages.id, row.userMessageId));
        }
      }
      await db
        .update(schema.chainRuns)
        .set({ status: "cancelled", updatedAt: now })
        .where(
          and(
            eq(schema.chainRuns.id, chain.id),
            inArray(schema.chainRuns.status, ["running", "failed"]),
          ),
        );
      await db
        .update(schema.chainSteps)
        .set({ status: "cancelled", updatedAt: now })
        .where(
          and(
            eq(schema.chainSteps.chainId, chain.id),
            inArray(schema.chainSteps.status, ["pending", "dispatching", "running", "failed"]),
          ),
        );
      await db.insert(schema.messages).values({
        sessionId: chain.sessionId,
        senderType: "system",
        memberId: null,
        senderName: "系统",
        content: `流水线已停止（停在第 ${chain.currentStep}/${chain.totalSteps} 步），后面的步骤不再执行。`,
        targetMemberIds: "[]",
        hostStatus: null,
        replyToId: current?.userMessageId ?? null,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  retryChainStep: defineAction({
    description:
      "从失败的那一步重试链式流水线：重新派发该步（上一步成果全文与图片照常带上，第一步重试带回原附件），成功后自动继续后面的步骤。若该步其实已收到回复（改走中转后落地）或还在等待中，不重复调用，直接续跑/继续等。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({ chainId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      // 先推进一次：失败步若已收到回复会自动续跑，不用重试。
      await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
      const loaded = await loadChain(ctx, args.chainId);
      if (!loaded) throw new Error("找不到这条流水线");
      const { chain, steps } = loaded;
      if (chain.status === "done") return { ok: true };
      if (chain.status === "cancelled") {
        throw new Error("这条流水线已停止，重新发一条链吧");
      }
      const groupRows = steps.filter(
        (row) => row.stepIndex === chain.currentStep,
      );
      if (groupRows.length === 0) throw new Error("找不到要重试的步骤");
      const failedRows = groupRows.filter((row) => row.status === "failed");
      if (failedRows.length === 0) {
        if (groupRows.some((row) => row.status === "running" || row.status === "dispatching")) {
          return { ok: true };
        }
        throw new Error("这一步没有失败，不用重试");
      }
      // 只重试组内失败的成员，已完成的并行成员不重复调用；上次
      // 尝试还在等待中的（改走中转后还没回）恢复等待状态，回复
      // 落地自动续跑，不重复调用烧钱。
      for (const step of failedRows) {
        if (step.userMessageId) {
          const [userMessage] = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.id, step.userMessageId))
            .limit(1);
          if (
            userMessage &&
            (userMessage.hostStatus === "pending" ||
              userMessage.hostStatus === "processing")
          ) {
            await db
              .update(schema.chainSteps)
              .set({ status: "running", error: null, updatedAt: new Date() })
              .where(
                and(
                  eq(schema.chainSteps.id, step.id),
                  eq(schema.chainSteps.status, "failed"),
                ),
              );
            continue;
          }
        }
        try {
          await executeChainStep(ctx, chain.id, step.id, {
            fromStatus: "failed",
          });
        } catch {
          // 已记失败停链；同组其他失败成员照常重试。
        }
      }
      const after = await loadChain(ctx, chain.id);
      if (after && after.chain.status !== "done" && after.chain.status !== "cancelled") {
        const afterRows = after.steps.filter(
          (row) => row.stepIndex === after.chain.currentStep,
        );
        await db
          .update(schema.chainRuns)
          .set({
            status: afterRows.some((row) => row.status === "failed")
              ? "failed"
              : "running",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.chainRuns.id, chain.id),
              inArray(schema.chainRuns.status, ["running", "failed"]),
            ),
          );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  startDiscussion: defineAction({
    description:
      "开启一场自主讨论：Wang 选参与成员（2–6 位文本座位，总管主持不下场）、话题、轮数（默认 3 轮）、token 上限与时长上限。总管先开场界定问题、拆子问题、按成员特长分配视角角色（乐观/怀疑/实操/证据/逻辑/成本/用户派）并给出聚焦问题；第一轮并行独立发言，第二轮起轮流点名反驳补充，每人每轮 300–500 字；每轮后主持人短评共识/分歧并判定继续/提前收尾（趋同省成本）/建议加轮（等 Wang 确认不自动加）；终局总管结构化总结（结论/共识/分歧/猜测与待查证/行动清单/风险，只引用发言原文标出处）后成员逐个表态投票（表态派发后 3 分钟未回复的成员按未表态处理、取消其等待并以已有票数计票收尾、点名未表态者，不卡住整场）。开始前预估用量，token/时长任一触顶自动转总结；联网开关决定成员能否查证带来源。同一会话同时只跑一场。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      sessionId: z.number().int().positive(),
      topic: z.string().trim().min(1, "先写讨论话题").max(1000),
      memberIds: z.array(z.number().int().positive()).min(2).max(6),
      rounds: z.number().int().min(2).max(5).default(3),
      tokenBudget: z.number().int().min(50000).max(2000000).default(300000),
      maxMinutes: z.number().int().min(5).max(60).default(20),
    }),
    response: z.object({
      discussionId: z.number(),
      estimatedTokens: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const session = await loadSession(ctx, args.sessionId);
      const members = await loadMembers(ctx);
      const host = members.find((member) => member.isHost);
      if (!host) throw new Error("找不到总管座位，没法主持讨论");
      const participants: MemberRow[] = [];
      for (const id of [...new Set(args.memberIds)]) {
        const member = resolveMember(members, id);
        if (!member || member.kind !== "ai" || member.hidden) {
          throw new Error("有参与成员不存在，请重新选择");
        }
        if (member.isHost) {
          throw new Error("总管负责主持，不下场发言，请选其他成员参与");
        }
        if (isImageSeat(member)) {
          throw new Error(`${vendorName(member)} 是生图座位，不能参加文字讨论`);
        }
        if (!member.enabled) {
          throw new Error(`${vendorName(member)} 已停用，先启用再叫它讨论`);
        }
        if (!isReachableSeat(member)) {
          throw new Error(`${vendorName(member)} 还没接入，不能参加讨论`);
        }
        participants.push(member);
      }
      if (participants.length < 2) {
        throw new Error("自主讨论至少选两位成员");
      }
      const [activeDiscussion] = await db
        .select({ id: schema.discussionRuns.id })
        .from(schema.discussionRuns)
        .where(
          and(
            eq(schema.discussionRuns.sessionId, session.id),
            inArray(schema.discussionRuns.status, [
              "running",
              "awaiting_extension",
            ]),
          ),
        )
        .limit(1);
      if (activeDiscussion) {
        throw new Error("这个会话已经有一场讨论在跑，先结束它再开新的");
      }
      const history = await loadSessionHistory(ctx, session.id);
      const baseContextTokens = Math.min(
        30000,
        history
          .filter(
            (row) =>
              row.senderType !== "system" &&
              !(row.senderType === "user" && row.roundKind === "discussion"),
          )
          .reduce((sum, row) => sum + messageTokens(row), 0),
      );
      const estimatedTokens = estimateDiscussionTokens(
        participants.length,
        args.rounds,
        baseContextTokens,
      );
      const roles = assignDiscussionRoles(participants);
      const [run] = await db
        .insert(schema.discussionRuns)
        .values({
          sessionId: session.id,
          topic: args.topic,
          status: "running",
          phase: "opening",
          currentRound: 0,
          totalRounds: args.rounds,
          memberIds: JSON.stringify(participants.map((member) => member.id)),
          roles: JSON.stringify(roles),
          hostMemberId: host.id,
          tokenBudget: args.tokenBudget,
          estimatedTokens,
          deadlineAt: new Date(Date.now() + args.maxMinutes * 60_000),
        })
        .returning();
      if (!run) throw new Error("讨论没能创建，请再试一次");
      const userSeat = members.find((member) => member.kind === "user");
      await db.insert(schema.messages).values({
        sessionId: session.id,
        senderType: "user",
        memberId: userSeat?.id ?? null,
        senderName: userSeat?.name ?? "Wang",
        content: `开启讨论：${args.topic}\n（${participants.map((member) => `${vendorName(member)}·${roles[String(member.id)]}`).join("、")} · ${args.rounds} 轮 · 总管主持 · 预估约 ${Math.round(estimatedTokens / 1000)}k token，上限 ${Math.round(args.tokenBudget / 1000)}k / ${args.maxMinutes} 分钟）`,
        targetMemberIds: "[]",
        hostStatus: null,
        roundKind: "discussion-topic",
      });
      await createDiscussionTurns(ctx, run, "opening", 0, [host.id]);
      await touchSession(ctx, session.id);
      ctx.invalidateQueries();
      await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
      return { discussionId: run.id, estimatedTokens };
    },
  }),

  controlDiscussion: defineAction({
    description:
      "控制一场自主讨论：steer 插话转向（text 为插话内容，立即显示在会话里并注入下一回合，最高优先级）；end 提前结束并总结（在跑的回合落地后直接总结）；extend 延长一轮（主持人建议加轮时确认，或跑动中主动加，最多 6 轮）；stop 直接停止不总结（取消等待，后续回合不再执行，已发言保留）；retry 重试失败的主持人回合或整轮无人发言的轮次。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      discussionId: z.number().int().positive(),
      action: z.enum(["steer", "end", "extend", "stop", "retry", "addBudget"]),
      addTokens: z.number().int().min(1000).max(2000000).default(100000),
      text: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const loaded = await loadDiscussion(ctx, args.discussionId);
      if (!loaded) throw new Error("找不到这场讨论");
      const { run, turns } = loaded;
      if (run.status === "done" || run.status === "cancelled") {
        throw new Error("这场讨论已经结束");
      }
      const members = await loadMembers(ctx);
      const hostId =
        run.hostMemberId ?? members.find((member) => member.isHost)?.id;
      if (args.action === "addBudget") {
        await db.update(schema.discussionRuns).set({ tokenBudget: run.tokenBudget + args.addTokens, budgetStatus: "ok", updatedAt: new Date() }).where(eq(schema.discussionRuns.id, run.id));
        ctx.invalidateQueries();
        await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
        return { ok: true };
      }
      if (args.action === "steer") {
        if (!args.text) throw new Error("先写要插的话");
        const notes = [...parseSteerNotes(run.steerNotes), args.text];
        await db
          .update(schema.discussionRuns)
          .set({ steerNotes: JSON.stringify(notes), updatedAt: new Date() })
          .where(eq(schema.discussionRuns.id, run.id));
        const userSeat = members.find((member) => member.kind === "user");
        await db.insert(schema.messages).values({
          sessionId: run.sessionId,
          senderType: "user",
          memberId: userSeat?.id ?? null,
          senderName: userSeat?.name ?? "Wang",
          content: `插话：${args.text}`,
          targetMemberIds: "[]",
          hostStatus: null,
          roundKind: "discussion-steer",
        });
        ctx.invalidateQueries();
        return { ok: true };
      }
      if (args.action === "end") {
        if (run.status === "awaiting_extension") {
          await db
            .update(schema.discussionRuns)
            .set({
              status: "running",
              phase: "summary",
              endReason: "Wang 决定不再加轮，直接总结",
              updatedAt: new Date(),
            })
            .where(eq(schema.discussionRuns.id, run.id));
          await createDiscussionTurns(ctx, run, "summary", run.currentRound, [
            hostId ?? 0,
          ]);
        } else if (run.status === "failed") {
          throw new Error("这场讨论已停住，点重试或停止");
        } else {
          await db
            .update(schema.discussionRuns)
            .set({ endReason: "Wang 提前结束", updatedAt: new Date() })
            .where(eq(schema.discussionRuns.id, run.id));
        }
        ctx.invalidateQueries();
        await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
        return { ok: true };
      }
      if (args.action === "extend") {
        if (run.totalRounds >= 6) {
          throw new Error("讨论最多 6 轮，已经到上限");
        }
        if (run.phase === "summary" || run.phase === "vote") {
          throw new Error("已经在总结阶段，不能再加轮");
        }
        const wasAwaiting = run.status === "awaiting_extension";
        await db
          .update(schema.discussionRuns)
          .set({
            status: "running",
            totalRounds: run.totalRounds + 1,
            // 加轮同时把时长上限顺延 10 分钟；token 上限不自动放宽，
            // 触顶仍会转总结（界面会显示用量，Wang 可另开一场）。
            deadlineAt: run.deadlineAt
              ? new Date(
                  Math.max(run.deadlineAt.getTime(), Date.now()) + 10 * 60_000,
                )
              : null,
            ...(wasAwaiting
              ? { phase: "round" as const, currentRound: run.currentRound + 1 }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.discussionRuns.id, run.id));
        if (wasAwaiting) {
          await createDiscussionTurns(
            ctx,
            run,
            "speech",
            run.currentRound + 1,
            parseTargetIds(run.memberIds),
          );
        }
        ctx.invalidateQueries();
        await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
        return { ok: true };
      }
      if (args.action === "stop") {
        const now = new Date();
        for (const turn of turns) {
          if (!turn.userMessageId) continue;
          if (turn.status !== "running" && turn.status !== "dispatching") {
            continue;
          }
          await db
            .update(schema.directDispatches)
            .set({ status: "cancelled", error: "讨论已停止", updatedAt: now })
            .where(
              and(
                eq(schema.directDispatches.userMessageId, turn.userMessageId),
                inArray(schema.directDispatches.status, [
                  "pending",
                  "processing",
                ]),
              ),
            );
          await db
            .update(schema.hubDispatches)
            .set({ status: "failed", error: "讨论已停止", updatedAt: now })
            .where(
              and(
                eq(schema.hubDispatches.userMessageId, turn.userMessageId),
                inArray(schema.hubDispatches.status, [
                  "pending",
                  "processing",
                ]),
              ),
            );
          await db
            .update(schema.messages)
            .set({ hostStatus: "failed" })
            .where(
              and(
                eq(schema.messages.id, turn.userMessageId),
                inArray(schema.messages.hostStatus, ["pending", "processing"]),
              ),
            );
        }
        await db
          .update(schema.discussionRuns)
          .set({ status: "cancelled", updatedAt: now })
          .where(eq(schema.discussionRuns.id, run.id));
        await db
          .update(schema.discussionTurns)
          .set({ status: "cancelled", updatedAt: now })
          .where(
            and(
              eq(schema.discussionTurns.discussionId, run.id),
              inArray(schema.discussionTurns.status, [
                "pending",
                "dispatching",
                "running",
                "failed",
              ]),
            ),
          );
        await discussionSystemNote(
          ctx,
          run,
          `讨论已停止（第 ${run.currentRound}/${run.totalRounds} 轮），后续回合不再执行，已发言保留。`,
        );
        return { ok: true };
      }
      // retry：只重试失败阶段的失败回合（主持人回合或整轮发言）。
      if (run.status !== "failed") {
        throw new Error("这场讨论没有停住，不用重试");
      }
      const failedTurns = turns.filter((turn) => turn.status === "failed");
      if (failedTurns.length === 0) {
        throw new Error("没有失败的回合可重试");
      }
      await db
        .update(schema.discussionTurns)
        .set({ status: "pending", error: null, updatedAt: new Date() })
        .where(
          inArray(
            schema.discussionTurns.id,
            failedTurns.map((turn) => turn.id),
          ),
        );
      await db
        .update(schema.discussionRuns)
        .set({ status: "running", endReason: "", updatedAt: new Date() })
        .where(eq(schema.discussionRuns.id, run.id));
      ctx.invalidateQueries();
      await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
      return { ok: true };
    },
  }),

  getContextPreview: defineAction({
    description:
      "预览下一次发送实际会组装的上下文（不发送）：按会话当前范围/置顶/摘要，为每位目标成员组装一份（外部模型与三个 Muse 同一套组装；Muse 座位的是实际发进 Hub 的全文，route=hub，超 Hub 长度上限的裁剪在 trimNote 标明），每份组装开头带该成员身份文档（存 DB 的 Markdown，指挥台可编辑；外部座位每次完整带上作 system 固定前缀，Muse 座位每会话首次完整、后续增量不重复、文档改过自动补发，identityDocMode 标明 full/omitted/minimal；生图座位不带）+「本次派发」一行（会话/单聊或群聊/本次模型/当前名单），含摘要与置顶长度、原文条数、估算 token 和组装后完整文本；content 传输入框草稿时会作为当前问题原文附在最后，带引用（quoteMessageId/quoteExcerpt/quoteSenderName）时组装里标明引用出处。不传目标成员时给一份通用组装。",
    request: z.object({
      sessionId: z.number().int().positive(),
      targetMemberIds: z.array(z.number().int().positive()).max(20).default([]),
      content: z.string().max(4000).default(""),
      attachmentIds: z
        .array(z.number().int().positive())
        .max(MAX_ATTACHMENTS_PER_MESSAGE)
        .default([]),
      quoteMessageId: z.number().int().positive().nullable().default(null),
      quoteExcerpt: z.string().trim().max(1000).default(""),
      quoteSenderName: z.string().trim().max(60).default(""),
      quotes: z.array(quoteRefSchema).max(MAX_QUOTES).default([]),
      skillId: z.number().int().positive().nullable().default(null),
      skillAuto: z.boolean().default(true),
    }),
    response: z.object({
      contextScope: contextScopeSchema,
      assemblies: z.array(assembledContextSchema),
    }),
    async handler(ctx, args) {
      const session = await loadSession(ctx, args.sessionId);
      const members = await loadMembers(ctx);
      const history = await loadSessionHistory(ctx, session.id);
      const targets: (MemberRow | null)[] = [];
      for (const id of args.targetMemberIds) {
        const resolved = resolveMember(members, id);
        if (resolved && !resolved.hidden && !targets.includes(resolved)) {
          targets.push(resolved);
        }
      }
      if (targets.length === 0) targets.push(null);
      const previewAttachments: AttachmentInfo[] = [];
      if (args.attachmentIds.length > 0) {
        const rows = await ctx
          .db<typeof schema>()
          .select()
          .from(schema.attachments)
          .where(inArray(schema.attachments.id, args.attachmentIds))
          .orderBy(asc(schema.attachments.id));
        for (const row of rows) {
          previewAttachments.push(await toAttachment(ctx, row, true));
        }
      }
      const previewGlobalContext = await loadGlobalContext(ctx);
      const previewSelections = parseTargetModels(session.modelSelections);
      const previewQuotes: QuoteRef[] =
        args.quotes.length > 0
          ? args.quotes.map((quote) => ({
              messageId: quote.messageId,
              senderName: quote.senderName || "成员",
              excerpt: quote.excerpt.trim(),
            }))
          : args.quoteMessageId !== null && args.quoteExcerpt.trim()
            ? [
                {
                  messageId: args.quoteMessageId,
                  senderName: args.quoteSenderName || "成员",
                  excerpt: args.quoteExcerpt.trim(),
                },
              ]
            : [];
      const previewQuote = previewQuotes[0] ?? null;
      const previewSkill = resolveSkill(await loadSkills(ctx), {
        skillId: args.skillId,
        skillAuto: args.skillAuto,
        matchText: args.content.trim(),
      });
      const previewHubLevels = await hubDispatchLevels(
        ctx,
        targets
          .filter((member): member is MemberRow => Boolean(member))
          .filter(isClaudeSeat)
          .map((member) => member.id),
      );
      const { plans: previewHubPlans, levels: previewEffectiveLevels } =
        await hubDispatchPlans(
          ctx,
          session,
          targets
            .filter((member): member is MemberRow => Boolean(member))
            .filter(isClaudeSeat)
            .map((member) => member.id),
          {
            globalContext: previewGlobalContext,
            currentMessageId: null,
            levels: previewHubLevels,
          },
        );
      const previewLedgerAssembly =
        (await loadContextAssemblyMode(ctx)) === "ledger";
      const previewIdentityForce = await identityDocForceIds(
        ctx,
        session.id,
        targets
          .filter((member): member is MemberRow => Boolean(member))
          .filter(isClaudeSeat),
        members,
      );
      return {
        contextScope: session.contextScope,
        assemblies: targets.map((member) =>
          member && isClaudeSeat(member)
            ? assembleHubContext(session, history, {
                level: previewEffectiveLevels.get(member.id) ?? 0,
                hubPlan: previewHubPlans.get(member.id),
                identityDocForce: previewIdentityForce.has(member.id),
                globalContext: previewGlobalContext,
                roster: members,
                targetMember: member,
                currentContent: args.content.trim(),
                currentSenderName: "Wang",
                currentAttachments: previewAttachments,
                currentQuote: previewQuote,
                currentQuotes: previewQuotes,
                mentionText: `@${member.accountName ?? member.name}`,
              })
            : assembleContext(session, history, {
                scope: session.contextScope,
                targetMemberId: member?.id ?? null,
                targetMemberName: member ? vendorName(member) : "通用",
                currentContent: args.content.trim(),
                currentSenderName: "Wang",
                currentAttachments: previewAttachments,
                currentQuote: previewQuote,
                currentQuotes: previewQuotes,
                vision: member ? visionSupportOf(member) : "unknown",
                globalContext: previewGlobalContext,
                windowTokens: member
                  ? contextWindowOf(
                      member,
                      previewSelections[String(member.id)],
                    )
                  : null,
                calibrationFactor: member?.usageCalibration ?? 1,
                identity:
                  member && !isImageSeat(member)
                    ? identityInjection(member, members, {
                        modelName:
                          previewSelections[String(member.id)] ??
                          selectedModelOf(member),
                        sessionTitle: session.title,
                        direct: session.directMemberId === member.id,
                      })
                    : undefined,
                skill:
                  member && isImageSeat(member) ? null : previewSkill,
                ledger: previewLedgerAssembly,
              }),
        ).map((entry, index) => {
          const member = targets[index];
          return member && isImageSeat(member)
            ? imageSeatAssembly(
                entry,
                history,
                args.content.trim(),
                previewQuote?.excerpt ?? "",
                previewQuote?.messageId ?? null,
                previewQuotes,
              )
            : entry;
        }),
      };
    },
  }),

  getMessageContextPreview: defineAction({
    description:
      "查看一条已发送用户消息当时实际组装的上下文（发送预览）：范围、每位被叫成员（外部模型与 Muse 座位同一套组装，Muse 的是实际派发进 Hub 的全文与裁剪标注）的摘要/置顶长度、原文条数、估算 token 与组装后完整文本。isSnapshot 为 true 表示这是发送时存下的原样组装；旧消息没有快照时按当前设置重组并标为 false。",
    request: z.object({ messageId: z.number().int().positive() }),
    response: z.object({
      messageId: z.number(),
      contextScope: contextScopeSchema,
      isSnapshot: z.boolean(),
      assemblies: z.array(assembledContextSchema),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [message] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!message) throw new Error("找不到这条消息，可能已被删除");
      const snapshot = parseContextSnapshot(message.contextSnapshot);
      if (snapshot.length > 0) {
        return {
          messageId: message.id,
          contextScope: message.contextScope,
          isSnapshot: true,
          assemblies: snapshot,
        };
      }
      if (message.sessionId === null) {
        throw new Error("这条消息没有可预览的上下文");
      }
      const session = await loadSession(ctx, message.sessionId);
      const members = await loadMembers(ctx);
      const history = (await loadSessionHistory(ctx, session.id)).filter(
        (row) => row.id < message.id,
      );
      const targets = parseTargetIds(message.targetMemberIds)
        .map((id) => resolveMember(members, id))
        .filter((member): member is MemberRow => Boolean(member));
      const assembleFor: (MemberRow | null)[] =
        targets.length > 0 ? targets : [null];
      const messageAttachments =
        (await loadAttachmentsByMessage(ctx, [message.id], true)).get(
          message.id,
        ) ?? [];
      const messageGlobalContext = await loadGlobalContext(ctx);
      const messageLedgerAssembly =
        (await loadContextAssemblyMode(ctx)) === "ledger";
      const messageQuotes = quotesOfRow(message);
      const quote = messageQuotes[0] ?? null;
      return {
        messageId: message.id,
        contextScope: message.contextScope,
        isSnapshot: false,
        assemblies: assembleFor.map((member) =>
          member && isClaudeSeat(member)
            ? assembleHubContext(
                { ...session, contextScope: message.contextScope },
                history,
                {
                  globalContext: messageGlobalContext,
                  roster: members,
                  targetMember: member,
                  currentContent: message.content,
                  currentSenderName: message.senderName,
                  currentAttachments: messageAttachments,
                  currentQuote: quote,
                  currentQuotes: messageQuotes,
                  mentionText: `@${member.accountName ?? member.name}`,
                },
              )
            : assembleContext(session, history, {
                scope: message.contextScope,
                targetMemberId: member?.id ?? null,
                targetMemberName: member ? vendorName(member) : "通用",
                currentContent: message.content,
                currentSenderName: message.senderName,
                currentAttachments: messageAttachments,
                currentQuote: quote,
                currentQuotes: messageQuotes,
                vision: member ? visionSupportOf(member) : "unknown",
                globalContext: messageGlobalContext,
                windowTokens: member ? contextWindowOf(member) : null,
                calibrationFactor: member?.usageCalibration ?? 1,
                identity:
                  member && !isImageSeat(member)
                    ? identityInjection(member, members, {
                        modelName: selectedModelOf(member),
                        sessionTitle: session.title,
                        direct: session.directMemberId === member.id,
                      })
                    : undefined,
                ledger: messageLedgerAssembly,
              }),
        ).map((entry, index) => {
          const member = assembleFor[index];
          return member && isImageSeat(member)
            ? imageSeatAssembly(
                entry,
                history,
                message.content,
                quote?.excerpt ?? "",
                quote?.messageId ?? null,
                messageQuotes,
              )
            : entry;
        }),
      };
    },
  }),

  clearMessages: defineAction({
    description: "只清空指定会话（sessionId）的消息记录，其他会话和成员名单不受影响；运营表/附件/消息/摘要同事务清理，blob 登记 GC 后核查跨会话引用再删，故障完整回滚。",
    request: z.object({ sessionId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await loadSession(ctx, args.sessionId);
      await sessionCleanupBatch(ctx, args.sessionId, "clear");
      await touchSession(ctx, args.sessionId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addMember: defineAction({
    description:
      "添加一位新的模型成员（名称、角色、服务商类型、模型名、可选接口地址、接入状态、启用与否）；不接收也不保存 API Key。",
    request: memberInputSchema,
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      await assertNameAvailable(ctx, args.name, null);
      const endpointUrl = validateEndpoint(args.endpointUrl);
      const providerType =
        args.providerType === "user" || args.providerType === "muse"
          ? "other"
          : args.providerType;
      // Only the builtin executor seats may carry the hub route.
      const connectionStatus =
        args.connectionStatus === "hub" ? "pending" : args.connectionStatus;
      const maxSort = members.reduce((max, member) => Math.max(max, member.sortOrder), 0);
      // New seats sit before Wang's own seat when possible.
      const userSeat = members.find((member) => member.kind === "user");
      const sortOrder = userSeat ? userSeat.sortOrder : maxSort + 1;
      if (userSeat) {
        await db
          .update(schema.members)
          .set({ sortOrder: userSeat.sortOrder + 1, updatedAt: new Date() })
          .where(eq(schema.members.id, userSeat.id));
      }
      const color =
        AVATAR_COLORS[members.length % AVATAR_COLORS.length] ?? "#64748b";
      const symbol = (args.name.trim().charAt(0) || "A").toUpperCase();
      const [inserted] = await db
        .insert(schema.members)
        .values({
          name: args.name,
          role: args.role,
          kind: "ai",
          providerType,
          modelName: args.modelName,
          accountName: null,
          endpointUrl,
          connectionStatus,
          enabled: args.enabled,
          isBuiltin: false,
          isHost: false,
          color,
          symbol,
          sortOrder,
        })
        .returning();
      if (!inserted) throw new Error("成员没能添加成功，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(inserted) };
    },
  }),

  updateMember: defineAction({
    description:
      "编辑一位成员的资料；Muse 总管始终在线启用，两个 Muse 执行号固定为经 Hub 转发（可改名称、角色与启用），Wang 的座位只改名称与角色；不接收也不保存 API Key。",
    request: memberInputSchema.extend({ id: z.number().int().positive() }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const existing = members.find((member) => member.id === args.id);
      if (!existing) throw new Error("找不到这位成员，可能已被删除");
      await assertNameAvailable(ctx, args.name, args.id);
      const endpointUrl = validateEndpoint(args.endpointUrl);

      const patch: Partial<MemberRow> = {
        name: args.name,
        role: args.role,
        symbol: existing.isBuiltin
          ? existing.symbol
          : (args.name.trim().charAt(0) || "A").toUpperCase(),
        updatedAt: new Date(),
      };
      if (existing.isHost) {
        patch.providerType = "muse";
        patch.connectionStatus = "connected";
        patch.enabled = true;
        patch.modelName = args.modelName;
        patch.endpointUrl = null;
      } else if (isHubSeat(existing)) {
        // Executor seats keep their Hub route and account; only the
        // display fields and the enabled switch are editable.
        patch.providerType = "muse";
        patch.connectionStatus = "hub";
        patch.enabled = args.enabled;
        patch.modelName = args.modelName;
        patch.endpointUrl = null;
      } else if (existing.kind === "user") {
        patch.providerType = "user";
        patch.connectionStatus = "connected";
        patch.enabled = true;
      } else {
        patch.providerType =
          args.providerType === "user" || args.providerType === "muse"
            ? "other"
            : args.providerType;
        // Members with a model picker keep the persisted selection;
        // editing the profile never silently switches their model.
        patch.modelName =
          parseModelOptions(existing).length > 0
            ? selectedModelOf(existing)
            : args.modelName;
        patch.endpointUrl = endpointUrl;
        patch.connectionStatus =
          args.connectionStatus === "hub" ? "pending" : args.connectionStatus;
        patch.enabled = args.enabled;
      }

      const [updated] = await db
        .update(schema.members)
        .set(patch)
        .where(eq(schema.members.id, args.id))
        .returning();
      if (!updated) throw new Error("成员资料没能保存，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),

  selectMemberModel: defineAction({
    description:
      "为一位厂商座位选择当前模型（如 GLM 选 glm-5.3-flash 日常跑量或 glm-5.3 旗舰，OpenAI 选 gpt-6.2-sol 日常主力或 gpt-6.3-astra 旗舰，DeepSeek 选 deepseek-flash 或 deepseek-v4-pro，OpenAI 生图选 gpt-image-2.6-flare 快速或 gpt-image-2.6-sunburst 精细，Gemini 生图选 gemini-nano-banana-3 最新或 gemini-nano-banana-2.1 上一代）。传 sessionId 时选择只记在这个会话里（该会话之后叫它就用这个模型），不传则改全局默认模型。界面上座位永远只显示厂商名，所选模型只在选择菜单选中态和回复标注里可见。@GLM-5.3、@GPT-6.3-Astra 这类带模型名的写法只影响当次调用，不改变这里的选择。",
    request: z.object({
      memberId: z.number().int().positive(),
      modelName: z.string().trim().min(1).max(120),
      sessionId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const seat = members.find((member) => member.id === args.memberId);
      if (!seat || seat.hidden) throw new Error("找不到这位成员");
      const options = parseModelOptions(seat).filter(
        (option) => option.enabled,
      );
      if (!options.some((option) => option.modelName === args.modelName)) {
        throw new Error(
          `${vendorName(seat)} 没有 ${args.modelName} 这个可选模型`,
        );
      }
      if (args.sessionId !== null) {
        const session = await loadSession(ctx, args.sessionId);
        const selections = parseTargetModels(session.modelSelections);
        selections[String(seat.id)] = args.modelName;
        await db
          .update(schema.sessions)
          .set({
            modelSelections: JSON.stringify(selections),
            updatedAt: new Date(),
          })
          .where(eq(schema.sessions.id, session.id));
        ctx.invalidateQueries();
        return {
          member: {
            ...toMember(seat),
            selectedModel: args.modelName,
            modelName: args.modelName,
          },
        };
      }
      const [updated] = await db
        .update(schema.members)
        .set({
          selectedModel: args.modelName,
          modelName: args.modelName,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, seat.id))
        .returning();
      if (!updated) throw new Error("模型选择没能保存，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),

  setMemberModelOptions: defineAction({
    description:
      "为一位厂商座位配置内部可选模型列表（成员管理里增删模型用）：options 每项含 modelName（调用 API 用的模型 ID）、label（显示名/回复标注名，如 GLM-5.3）、shortLabel（短名）、note（说明，如旗舰·难题攻坚）、enabled（启用/停用，停用的不出现在选择菜单）、contextWindowTokens（登记上下文窗口 token，圆环/压缩/超窗保护按它算，不传按厂商给保守默认）；selectedModel 指定默认模型，不传则保留现有选择或取第一个启用的。传空数组则取消选择器、回到固定模型。界面上座位只显示厂商名，模型只在选择菜单和回复标注里可见。",
    request: z.object({
      memberId: z.number().int().positive(),
      options: z
        .array(
          z.object({
            modelName: z.string().trim().min(1).max(120),
            label: z.string().trim().min(1).max(60),
            shortLabel: z.string().trim().max(30).default(""),
            note: z.string().trim().max(60).default(""),
            enabled: z.boolean().default(true),
            contextWindowTokens: z
              .number()
              .int()
              .min(1000)
              .max(5000000)
              .nullable()
              .default(null),
          }),
        )
        .max(8),
      selectedModel: z.string().trim().max(120).nullable().default(null),
    }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      // Strictly this memberId: if it does not exist (or is a hidden
      // merged seat) error out — never write options onto another
      // member via mergedIntoId.
      const seat = members.find((member) => member.id === args.memberId);
      if (!seat || seat.hidden) {
        throw new Error(`找不到 id=${args.memberId} 的成员，可选模型没有保存`);
      }
      const seen = new Set<string>();
      const options = args.options.filter((option) => {
        if (seen.has(option.modelName)) return false;
        seen.add(option.modelName);
        return true;
      });
      const enabledOptions = options.filter((option) => option.enabled);
      const selected =
        enabledOptions.find(
          (option) => option.modelName === args.selectedModel,
        )?.modelName ??
        enabledOptions.find(
          (option) => option.modelName === seat.selectedModel,
        )?.modelName ??
        enabledOptions[0]?.modelName ??
        "";
      const [updated] = await db
        .update(schema.members)
        .set({
          // "null" marks an explicitly emptied list so the known-model
          // seeding never resurrects models the user deleted.
          modelOptions: options.length > 0 ? JSON.stringify(options) : "null",
          selectedModel: selected,
          modelName: selected || seat.modelName,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, seat.id))
        .returning();
      if (!updated) throw new Error("可选模型没能保存，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),

  deleteMember: defineAction({
    description: "删除一位自建成员（初始成员不可删除）；其历史消息保留发送者名称。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const existing = members.find((member) => member.id === args.id);
      if (!existing) throw new Error("找不到这位成员，可能已被删除");
      if (existing.isBuiltin) throw new Error("初始成员不能删除，可以停用");
      const queuedRows = await db
        .select()
        .from(schema.queuedSends)
        .where(eq(schema.queuedSends.status, "pending"));
      const sessionRows = await db.select().from(schema.sessions);
      const claimRows = await db
        .select({ resultBlobKey: schema.imageGenerationClaims.resultBlobKey })
        .from(schema.imageGenerationClaims)
        .where(eq(schema.imageGenerationClaims.memberId, args.id));
      const statements: BatchItem<"sqlite">[] = [
        db.update(schema.messages).set({ memberId: null }).where(eq(schema.messages.memberId, args.id)),
        db.update(schema.sessions).set({ directMemberId: null }).where(eq(schema.sessions.directMemberId, args.id)),
        db.update(schema.tasks).set({ assigneeMemberId: null }).where(eq(schema.tasks.assigneeMemberId, args.id)),
        db.update(schema.approvals).set({ memberId: null }).where(eq(schema.approvals.memberId, args.id)),
        db.update(schema.directDispatches).set({ status: "cancelled", error: "成员已删除", leaseExpiresAt: null, updatedAt: new Date() }).where(and(eq(schema.directDispatches.memberId, args.id), inArray(schema.directDispatches.status, ["pending", "processing"]))),
        db.update(schema.hubDispatches).set({ status: "failed", error: "成员已删除", updatedAt: new Date() }).where(and(eq(schema.hubDispatches.memberId, args.id), inArray(schema.hubDispatches.status, ["pending", "processing"]))),
        db.update(schema.chainSteps).set({ status: "cancelled", error: "成员已删除", updatedAt: new Date() }).where(and(eq(schema.chainSteps.memberId, args.id), inArray(schema.chainSteps.status, ["pending", "dispatching", "running", "failed"]))),
        db.update(schema.discussionRuns).set({ hostMemberId: null }).where(eq(schema.discussionRuns.hostMemberId, args.id)),
        db.delete(schema.discussionTurns).where(eq(schema.discussionTurns.memberId, args.id)),
        db.delete(schema.memberSessionContext).where(eq(schema.memberSessionContext.memberId, args.id)),
        db.delete(schema.contextDispatchSnapshots).where(eq(schema.contextDispatchSnapshots.memberId, args.id)),
        db.delete(schema.imageGenerationClaims).where(eq(schema.imageGenerationClaims.memberId, args.id)),
        db.delete(schema.appMeta).where(or(like(schema.appMeta.key, `identity-doc-sent:${args.id}:%`), eq(schema.appMeta.key, `hub-level:${args.id}`), like(schema.appMeta.key, `hub-watermark:${args.id}:%`))),
      ];
      for (const row of queuedRows) {
        const ids = parseTargetIds(row.targetMemberIds);
        if (ids.includes(args.id)) {
          statements.push(db.update(schema.queuedSends).set({ targetMemberIds: JSON.stringify(ids.filter((id) => id !== args.id)) }).where(eq(schema.queuedSends.id, row.id)));
        }
      }
      for (const row of sessionRows) {
        const ids = parseTargetIds(row.draftTargetIds);
        if (ids.includes(args.id)) {
          statements.push(db.update(schema.sessions).set({ draftTargetIds: JSON.stringify(ids.filter((id) => id !== args.id)) }).where(eq(schema.sessions.id, row.id)));
        }
      }
      statements.push(db.delete(schema.members).where(eq(schema.members.id, args.id)));
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      for (const key of new Set(claimRows.map((row) => row.resultBlobKey).filter(Boolean) as string[])) {
        await deleteBlobIfUnreferenced(ctx, key);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---- 指挥台 (command console) ----

  openDirectSession: defineAction({
    description:
      "打开与一位成员的 1v1 单聊会话（已有则复用，没有则新建「1v1 · 成员名」；单聊会话不占左侧会话列表，从成员入口进）；之后在该会话发消息会直达该成员。",
    request: z.object({ memberId: z.number().int().positive() }),
    response: z.object({
      sessionId: z.number(),
      title: z.string(),
      memberId: z.number(),
      created: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = resolveMember(members, args.memberId);
      if (!member || member.kind !== "ai" || member.hidden) {
        throw new Error("找不到这位成员");
      }
      const [existing] = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.directMemberId, member.id))
        .orderBy(asc(schema.sessions.id))
        .limit(1);
      if (existing) {
        return {
          sessionId: existing.id,
          title: existing.title,
          memberId: member.id,
          created: false,
        };
      }
      const [created] = await db
        .insert(schema.sessions)
        .values({
          title: `1v1 · ${vendorName(member)}`,
          directMemberId: member.id,
          // 单聊不占会话列表：新建即归档隐藏，成员入口进。
          archivedAt: new Date(),
        })
        .returning();
      if (!created) throw new Error("单聊会话没能创建，请再试一次");
      ctx.invalidateQueries();
      return {
        sessionId: created.id,
        title: created.title,
        memberId: member.id,
        created: true,
      };
    },
  }),

  createApproval: defineAction({
    description:
      "供总管 agent 使用：往审批中心写入一条待审批事项（title 标题、detail 说明、memberId 申请的成员），等 Wang 在指挥台批准或拒绝。",
    request: z.object({
      title: z.string().trim().min(1, "请填写审批标题").max(120),
      detail: z.string().trim().max(2000).default(""),
      memberId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ approval: approvalSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      if (
        args.memberId !== null &&
        !members.some((member) => member.id === args.memberId)
      ) {
        throw new Error("找不到申请审批的这位成员");
      }
      const [created] = await db
        .insert(schema.approvals)
        .values({
          title: args.title,
          detail: args.detail,
          memberId: args.memberId,
        })
        .returning();
      if (!created) throw new Error("审批事项没能写入");
      ctx.invalidateQueries();
      return { approval: toApproval(created, members) };
    },
  }),

  decideApproval: defineAction({
    description:
      "用户在指挥台批准或拒绝一条审批事项（可附备注）：带 pending 条件的单次 CAS 抢决定，并发双决定只有一方成功、另一方看到真实结果；Hub 卡先持久化唯一决定与待同步事件再同步 Hub，失败可按 decisionId 重试对账；普通决定进入转发队列并通知总管。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      id: z.number().int().positive(),
      decision: z.enum(["approved", "rejected"]),
      note: z.string().trim().max(500).default(""),
    }),
    response: z.object({
      approval: approvalSchema,
      notified: z.boolean(),
      alreadyDecided: z.boolean().default(false),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const [existing] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
      if (!existing) throw new Error("找不到这条审批事项");
      if (existing.status !== "pending") {
        return { approval: toApproval(existing, members), notified: false, alreadyDecided: true };
      }
      const decisionId = `approval:${args.id}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const isHub = existing.hubInteractionId !== null;
      const [decided] = await db.update(schema.approvals).set({
        status: args.decision, decisionNote: args.note,
        relayStatus: isHub ? "none" : "pending",
        decisionId, decisionSyncStatus: isHub ? "pending" : "none", decisionSyncError: null,
        decidedAt: new Date(), updatedAt: new Date(),
      }).where(and(eq(schema.approvals.id, args.id), eq(schema.approvals.status, "pending"))).returning();
      if (!decided) {
        const [current] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
        if (!current) throw new Error("找不到这条审批事项");
        return { approval: toApproval(current, members), notified: false, alreadyDecided: true };
      }
      await db.insert(schema.approvalDecisionEvents).values({
        approvalId: args.id, decisionId, decision: args.decision, note: args.note,
        syncStatus: isHub ? "pending" : "none",
      }).onConflictDoNothing();
      if (isHub) {
        let hubAccepted = false;
        try {
          await hubCall(ctx, `/api/interactions/${existing.hubInteractionId}/respond`, {
            method: "POST", body: { action: args.decision === "approved" ? "approve" : "reject", note: args.note || null },
          }, "Hub 审批");
          hubAccepted = true;
          const applySynced = async () => {
            await db.batch([
              db.update(schema.approvals).set({ relayStatus: "relayed", decisionSyncStatus: "synced", decisionSyncError: null, updatedAt: new Date() }).where(and(eq(schema.approvals.id, args.id), eq(schema.approvals.decisionId, decisionId))),
              db.update(schema.approvalDecisionEvents).set({ syncStatus: "synced", attempts: 1, updatedAt: new Date() }).where(eq(schema.approvalDecisionEvents.decisionId, decisionId)),
            ]);
          };
          try {
            await applySynced();
          } catch {
            // Hub 已接受、本地落账失败：重试一次落账；仍失败保持
            // pending（不降成 failed），走指挥台重试同步对账。
            await applySynced();
          }
          const [synced] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
          ctx.invalidateQueries();
          return { approval: toApproval(synced ?? decided, members), notified: true, alreadyDecided: false };
        } catch (error) {
          if (hubAccepted) {
            // Hub 已接受、本地连续落账失败：明确落 unknown
            // 待对账，重试时先 GET 核对、不会再 POST。
            await markDecisionSyncUnknown(ctx, args.id, decisionId, "Hub 已接受这个决定，但本地同步记录没写上，待对账");
            ctx.invalidateQueries();
            throw new Error("Hub 已接受这个决定，但本地同步记录没写上；请到指挥台点「重试同步」，会先向 Hub 对账补齐记录，不会重复发送");
          }
          const message = await noteHubError(ctx, error);
          // 超时/断网/5xx：请求可能已被 Hub 处理，结果未知，
          // 落 unknown 待对账；明确 4xx 拒绝才标 failed。
          const ambiguous = !(error instanceof HubError) || error.ambiguous;
          if (ambiguous) {
            await markDecisionSyncUnknown(ctx, args.id, decisionId, `同步 Hub 结果未知（${message}），待对账`);
            ctx.invalidateQueries();
            throw new Error(`决定已保存（${args.decision === "approved" ? "批准" : "拒绝"}），但同步 Hub 结果未知：${message}。已记为待对账，在指挥台点「重试同步」会先向 Hub 核对是否已处理，不会盲目重发。`);
          }
          await db.batch([
            db.update(schema.approvals).set({ decisionSyncStatus: "failed", decisionSyncError: message, updatedAt: new Date() }).where(and(eq(schema.approvals.id, args.id), eq(schema.approvals.decisionId, decisionId))),
            db.update(schema.approvalDecisionEvents).set({ syncStatus: "failed", syncError: message, attempts: 1, updatedAt: new Date() }).where(eq(schema.approvalDecisionEvents.decisionId, decisionId)),
          ]).catch(() => undefined);
          ctx.invalidateQueries();
          throw new Error(`决定已保存（${args.decision === "approved" ? "批准" : "拒绝"}），但同步 Hub 失败：${message}。可在指挥台重试同步，不会重复决定。`);
        }
      }
      const requester = members.find((member) => member.id === decided.memberId);
      const notified = await notifyConsole(ctx, [
        `AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）指挥台有一条审批已决定（approvalId: ${decided.id}，decisionId: ${decisionId}）：「${decided.title}」被 Wang ${args.decision === "approved" ? "批准" : "拒绝"}${args.note ? `，备注：${args.note}` : ""}。`,
        requester ? `请把这个决定经 Muse Hub 转达给申请成员 ${seatLabel(requester)}，然后调用 markApprovalRelayed（id 传 ${decided.id}）标记已转达。` : `请按这个决定继续处理，然后调用 markApprovalRelayed（id 传 ${decided.id}）标记已转达。`,
        "转达完即可，不需要在主对话里另外汇报；无法转达时保留待转发状态并说明原因。",
      ].join(""), `roundtable-approval-${decided.id}-${decisionId}`);
      ctx.invalidateQueries();
      return { approval: toApproval(decided, members), notified, alreadyDecided: false };
    },
  }),

  retryApprovalDecisionSync: defineAction({
    description: "重试把已保存的审批决定同步到 Hub：先 GET Hub 审批列表对账，Hub 已是同一决定只补本地记录不再发送，Hub 仍待处理才发送，冲突或查不到不盲发并记为待人工确认；不会重新决定。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ approval: approvalSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const [existing] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
      if (!existing) throw new Error("找不到这条审批事项");
      if (existing.hubInteractionId === null || existing.status === "pending" || !existing.decisionId) throw new Error("这条审批没有待同步的 Hub 决定");
      if (existing.decisionSyncStatus === "synced") return { approval: toApproval(existing, members) };
      const decisionId: string = existing.decisionId;
      // CAS 抢 60 秒同步租约（updatedAt 作租约时间戳，无需迁移）：
      // 同一决定最多一次有效 POST；并发重试只有一个能抢到，
      // 崩溃后租约过期可接管。
      const now = new Date();
      const leaseStaleBefore = new Date(now.getTime() - 60_000);
      const [leased] = await db.update(schema.approvals).set({ decisionSyncStatus: "syncing", updatedAt: now }).where(and(
        eq(schema.approvals.id, args.id),
        eq(schema.approvals.decisionId, decisionId),
        or(
          inArray(schema.approvals.decisionSyncStatus, ["pending", "failed", "unknown"]),
          and(eq(schema.approvals.decisionSyncStatus, "syncing"), lt(schema.approvals.updatedAt, leaseStaleBefore)),
        ),
      )).returning({ id: schema.approvals.id });
      if (!leased) {
        const [current] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
        if (current?.decisionSyncStatus === "synced") return { approval: toApproval(current, members) };
        throw new Error("正在同步 Hub，请稍候再试");
      }
      ctx.invalidateQueries();
      const applySynced = async () => {
        await db.batch([
          db.update(schema.approvals).set({ relayStatus: "relayed", decisionSyncStatus: "synced", decisionSyncError: null, updatedAt: new Date() }).where(and(eq(schema.approvals.id, args.id), eq(schema.approvals.decisionId, decisionId))),
          db.update(schema.approvalDecisionEvents).set({ syncStatus: "synced", syncError: null, updatedAt: new Date() }).where(eq(schema.approvalDecisionEvents.decisionId, decisionId)),
        ]);
      };
      // 重发前先对账：上次可能已发出但结果未知（unknown），
      // 也可能是 Hub 已接受但本地没落账（pending 残留）。
      // Hub 已是同一决定 → 只补本地账，绝不再 POST；
      // Hub 仍 pending → 上次没被处理，可安全发送；
      // 冲突/查不到/对账失败 → 不盲发，落 unknown 待人工确认。
      let reconcile: HubDecisionReconcile;
      try {
        reconcile = await reconcileHubDecision(ctx, existing.hubInteractionId, existing.status);
      } catch (error) {
        const message = await noteHubError(ctx, error);
        const restore = existing.decisionSyncStatus === "syncing" ? "unknown" : existing.decisionSyncStatus;
        await db.update(schema.approvals).set({ decisionSyncStatus: restore, decisionSyncError: `对账没成功，未重发：${message}`, updatedAt: new Date() }).where(and(eq(schema.approvals.id, args.id), eq(schema.approvals.decisionId, decisionId), eq(schema.approvals.decisionSyncStatus, "syncing"))).catch(() => undefined);
        ctx.invalidateQueries();
        throw new Error(`向 Hub 对账没成功，已暂停重发以免重复决定：${message}。稍后再点「重试同步」。`);
      }
      if (reconcile.kind === "already") {
        try {
          await applySynced();
        } catch {
          await markDecisionSyncUnknown(ctx, args.id, decisionId, "Hub 已是同一决定，但本地同步记录没写上，待对账");
          ctx.invalidateQueries();
          throw new Error("Hub 已是同一决定，但本地同步记录没写上；再点一次「重试同步」补齐记录即可，不会重复发送");
        }
        const [syncedRow] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
        ctx.invalidateQueries();
        return { approval: toApproval(syncedRow ?? existing, members) };
      }
      if (reconcile.kind === "conflict" || reconcile.kind === "not_found") {
        const detail = reconcile.kind === "conflict"
          ? `Hub 侧状态是「${reconcile.hubStatus}」，与本地决定「${existing.status}」不一致`
          : "在 Hub 审批列表里查不到这条审批";
        await markDecisionSyncUnknown(ctx, args.id, decisionId, `${detail}，待人工确认`);
        ctx.invalidateQueries();
        throw new Error(`没有重发：${detail}。请到 Hub 网站核对这条审批的真实状态后再处理，空间这边已记为待人工确认。`);
      }
      let hubAccepted = false;
      try {
        await hubCall(ctx, `/api/interactions/${existing.hubInteractionId}/respond`, {
          method: "POST", body: { action: existing.status === "approved" ? "approve" : "reject", note: existing.decisionNote || null },
        }, "Hub 审批同步重试");
        hubAccepted = true;
      } catch (error) {
        const message = await noteHubError(ctx, error);
        const ambiguous = !(error instanceof HubError) || error.ambiguous;
        if (ambiguous) {
          await markDecisionSyncUnknown(ctx, args.id, decisionId, `同步 Hub 结果未知（${message}），待对账`);
          ctx.invalidateQueries();
          throw new Error(`同步 Hub 结果未知：${message}。已记为待对账，再点「重试同步」会先向 Hub 核对，不会盲目重发。`);
        }
        await db.batch([
          db.update(schema.approvals).set({ decisionSyncStatus: "failed", decisionSyncError: message, updatedAt: new Date() }).where(and(eq(schema.approvals.id, args.id), eq(schema.approvals.decisionId, decisionId), eq(schema.approvals.decisionSyncStatus, "syncing"))),
          db.update(schema.approvalDecisionEvents).set({ syncStatus: "failed", syncError: message, updatedAt: new Date() }).where(eq(schema.approvalDecisionEvents.decisionId, decisionId)),
        ]).catch(() => undefined);
        ctx.invalidateQueries();
        throw new Error(`同步 Hub 仍失败：${message}`);
      }
      try {
        await applySynced();
      } catch {
        if (hubAccepted) {
          // Hub 已接受、本地落账失败：落 unknown 等对账，
          // 不标 failed 误导成 Hub 没收到。
          await markDecisionSyncUnknown(ctx, args.id, decisionId, "Hub 已接受这个决定，但本地同步记录没写上，待对账");
          ctx.invalidateQueries();
          throw new Error("Hub 已接受这个决定，但本地同步记录没写上；再点一次「重试同步」会先对账补齐记录，不会重复发送");
        }
        throw new Error("同步 Hub 仍失败：本地记录没写上");
      }
      const [synced] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, args.id)).limit(1);
      ctx.invalidateQueries();
      return { approval: toApproval(synced ?? existing, members) };
    },
  }),

  retryApprovalRelay: defineAction({
    description: "再次提醒总管转达一条已决定但还没转达的审批结果。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ notified: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const [existing] = await db
        .select()
        .from(schema.approvals)
        .where(eq(schema.approvals.id, args.id))
        .limit(1);
      if (!existing || existing.relayStatus !== "pending") {
        throw new Error("这条审批不需要转达");
      }
      const requester = members.find((member) => member.id === existing.memberId);
      const notified = await notifyConsole(
        ctx,
        `提醒：AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）指挥台的审批「${existing.title}」（approvalId: ${existing.id}）已${existing.status === "approved" ? "批准" : "拒绝"}${existing.decisionNote ? `，备注：${existing.decisionNote}` : ""}，还没转达。${requester ? `请经 Muse Hub 转达给 ${seatLabel(requester)}，` : "请按决定继续处理，"}然后调用 markApprovalRelayed（id 传 ${existing.id}）。`,
        `roundtable-approval-${existing.id}-retry-${Date.now()}`,
      );
      return { notified };
    },
  }),

  markApprovalRelayed: defineAction({
    description:
      "供总管 agent 使用：审批决定已转达给申请成员后，把它标记为已转达。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await ensureSeed(ctx);
      await ctx
        .db<typeof schema>()
        .update(schema.approvals)
        .set({ relayStatus: "relayed", updatedAt: new Date() })
        .where(eq(schema.approvals.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveSoul: defineAction({
    description:
      "保存一位成员的灵魂/角色文本。Muse 座位保存后进入同步队列并通知总管，由总管同步到对应账号（Hub 角色/SOUL 设置）；已接入的外部模型（如 DeepSeek）保存在空间里，总管下次调用其 API 时作为 system/角色文本传入；待接入成员先保存在空间里，接入后生效。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      memberId: z.number().int().positive(),
      soulText: z.string().max(8000),
    }),
    response: z.object({
      member: memberSchema,
      syncQueued: z.boolean(),
      notified: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = members.find((row) => row.id === args.memberId);
      if (!member || member.kind !== "ai") throw new Error("找不到这位成员");
      const claudeSeat = isClaudeSeat(member);
      // Direct: write SOUL.md into the member's Hub workspace files.
      let directSynced = false;
      const soulConfig = await loadHubConfig(ctx);
      if (claudeSeat && hubConfigured(soulConfig)) {
        try {
          const agents = await listHubAgents(ctx);
          const agent = hubAgentForMember(agents, member);
          if (!agent) {
            throw new HubError(
              `Hub 里没找到 ${seatLabel(member)} 对应的成员，灵魂文本没能直写`,
            );
          }
          const current = await hubCall<{ files: Record<string, string> }>(
            ctx,
            `/api/agents/${agent.id}/workspace-files`,
            {},
            "读取 Hub 灵魂文件",
          ).catch(() => null);
          const currentSoul = current?.files?.["SOUL.md"] ?? "";
          if (
            currentSoul.length > 8000 &&
            args.soulText.length <= 8000 &&
            currentSoul.startsWith(args.soulText.slice(0, 200))
          ) {
            throw new HubError(
              `Hub 里现有 SOUL.md 有 ${currentSoul.length} 字，超过编辑器 8000 字上限；为避免把后半截覆盖丢失，已拒绝保存。请先在 Hub 里精简或直接在 Hub 修改。`,
            );
          }
          await hubCall(
            ctx,
            `/api/agents/${agent.id}/workspace-files`,
            {
              method: "PUT",
              body: { files: { "SOUL.md": args.soulText } },
            },
            "把灵魂文本写入 Hub",
          );
          directSynced = true;
        } catch (error) {
          throw new Error(await noteHubError(ctx, error));
        }
      }
      const syncQueued = claudeSeat && !directSynced;
      const [updated] = await db
        .update(schema.members)
        .set({
          soulText: args.soulText,
          soulSyncStatus: directSynced
            ? "synced"
            : syncQueued
              ? "pending"
              : "local",
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("灵魂文本没能保存，请再试一次");
      let notified = directSynced;
      if (syncQueued) {
        notified = await notifyConsole(
          ctx,
          [
            `AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）指挥台里，Wang 更新了 ${seatLabel(member)} 的灵魂/角色文本，等待同步到对应账号。`,
            `请用 listPendingMessages 查看 pendingSoulSyncs 拿到全文，把它同步到该账号的角色/SOUL 设置（${member.isHost ? "这是你自己的账号，更新你自己的角色设定" : "经 Muse Hub 的成员角色设置同步"}），完成后调用 markSoulSynced（memberId 传 ${member.id}）。`,
            "同步完即可，不需要在主对话里另外汇报；无法同步时保留待同步状态并说明原因。",
          ].join(""),
          `roundtable-soul-${member.id}-${Date.now()}`,
        );
      }
      ctx.invalidateQueries();
      return { member: toMember(updated), syncQueued, notified };
    },
  }),

  markSoulSynced: defineAction({
    description:
      "供总管 agent 使用：某位成员的灵魂/角色文本已同步到对应账号后，标记为已同步。",
    request: z.object({ memberId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await ensureSeed(ctx);
      await ctx
        .db<typeof schema>()
        .update(schema.members)
        .set({ soulSyncStatus: "synced", updatedAt: new Date() })
        .where(eq(schema.members.id, args.memberId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  createTask: defineAction({
    description:
      "往任务看板加一条任务（title、detail、assigneeMemberId 指派成员、status 状态）。总管派活时用它登记；用户在指挥台新建时传 notifyManager=true 通知总管派发。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      title: z.string().trim().min(1, "请填写任务标题").max(160),
      detail: z.string().trim().max(2000).default(""),
      assigneeMemberId: z.number().int().positive().nullable().default(null),
      status: z.enum(["todo", "doing", "done"]).default("todo"),
      notifyManager: z.boolean().default(false),
    }),
    response: z.object({ task: taskSchema, notified: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const assignee =
        args.assigneeMemberId !== null
          ? members.find((member) => member.id === args.assigneeMemberId)
          : undefined;
      if (args.assigneeMemberId !== null && !assignee) {
        throw new Error("找不到指派的这位成员");
      }
      const [created] = await db
        .insert(schema.tasks)
        .values({
          title: args.title,
          detail: args.detail,
          assigneeMemberId: args.assigneeMemberId,
          status: args.status,
        })
        .returning();
      if (!created) throw new Error("任务没能创建");
      // Mirror into the Hub task board when direct connection is on.
      let hubMirrored = false;
      const taskConfig = await loadHubConfig(ctx);
      if (hubConfigured(taskConfig) && (!assignee || isClaudeSeat(assignee))) {
        try {
          const channelId = await ensureGeneralChannelId(ctx);
          let assigneeAgentId: number | null = null;
          if (assignee) {
            const agents = await listHubAgents(ctx);
            assigneeAgentId = hubAgentForMember(agents, assignee)?.id ?? null;
          }
          const hubTask = await hubCall<{ id: number }>(
            ctx,
            "/api/tasks",
            {
              method: "POST",
              body: {
                channel_id: channelId,
                title: args.title,
                instruction: args.detail || args.title,
                assignee_agent_id: assigneeAgentId,
              },
            },
            "在 Hub 创建任务",
          );
          await db
            .update(schema.tasks)
            .set({ hubTaskId: hubTask.id })
            .where(eq(schema.tasks.id, created.id));
          created.hubTaskId = hubTask.id;
          hubMirrored = true;
        } catch (error) {
          await noteHubError(ctx, error);
        }
      }
      let notified = hubMirrored;
      if (args.notifyManager && !hubMirrored) {
        notified = await notifyConsole(
          ctx,
          `AI 圆桌空间（slug: ai-yuan-zhuo-kong-jian）指挥台任务看板新增一条任务（taskId: ${created.id}）：「${created.title}」${created.detail ? `，说明：${created.detail}` : ""}${assignee ? `，指派给 ${seatLabel(assignee)}` : "，尚未指派"}。请安排派发（执行号经 Muse Hub），并用 updateTask 更新看板状态（派发后 doing，完成 done）。`,
          `roundtable-task-${created.id}`,
        );
      }
      ctx.invalidateQueries();
      return { task: toTask(created, members), notified };
    },
  }),

  updateTask: defineAction({
    description:
      "更新任务看板上的一条任务：标题、说明、指派成员或状态（todo 待派 / doing 进行中 / done 已完成）。总管派活和收尾时用它同步看板。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1).max(160).optional(),
      detail: z.string().trim().max(2000).optional(),
      assigneeMemberId: z.number().int().positive().nullable().optional(),
      status: z.enum(["todo", "doing", "done"]).optional(),
    }),
    response: z.object({ task: taskSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const patch: Partial<TaskRow> = { updatedAt: new Date() };
      if (args.title !== undefined) patch.title = args.title;
      if (args.detail !== undefined) patch.detail = args.detail;
      if (args.assigneeMemberId !== undefined) {
        if (
          args.assigneeMemberId !== null &&
          !members.some((member) => member.id === args.assigneeMemberId)
        ) {
          throw new Error("找不到指派的这位成员");
        }
        patch.assigneeMemberId = args.assigneeMemberId;
      }
      if (args.status !== undefined) patch.status = args.status;
      const [updated] = await db
        .update(schema.tasks)
        .set(patch)
        .where(eq(schema.tasks.id, args.id))
        .returning();
      if (!updated) throw new Error("找不到这条任务");
      if (updated.hubTaskId !== null) {
        const hubPatch: Record<string, unknown> = {};
        if (args.title !== undefined) hubPatch.title = args.title;
        if (args.detail !== undefined && args.detail) {
          hubPatch.instruction = args.detail;
        }
        if (args.status !== undefined) {
          hubPatch.status =
            args.status === "done"
              ? "done"
              : args.status === "doing"
                ? "running"
                : "pending";
        }
        if (Object.keys(hubPatch).length > 0) {
          await hubCall(
            ctx,
            `/api/tasks/${updated.hubTaskId}`,
            { method: "PATCH", body: hubPatch },
            "同步任务到 Hub",
          ).catch(async (error) => {
            await noteHubError(ctx, error);
          });
        }
      }
      ctx.invalidateQueries();
      return { task: toTask(updated, members) };
    },
  }),

  deleteTask: defineAction({
    description: "从任务看板删除一条任务。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await ensureSeed(ctx);
      const [existing] = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, args.id))
        .limit(1);
      if (existing?.hubTaskId !== null && existing?.hubTaskId !== undefined) {
        throw new Error("这条任务来自 Hub 看板，Hub 没有删除接口；可以把它标为已完成");
      }
      await ctx
        .db<typeof schema>()
        .delete(schema.tasks)
        .where(eq(schema.tasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateMemberSync: defineAction({
    description:
      "供总管 agent 使用：把真实读到的成员额度与状态同步进指挥台（quotaText 额度/余额说明、hubStatusText 状态说明）——Muse 座位从 Muse Hub 读，已接入外部模型（如 DeepSeek 余额）从其 API/连接器读。空间无法实时读取，卡片会标注为总管同步并显示同步时间；只写真实读到的内容，不要编造数字。",
    request: z.object({
      memberId: z.number().int().positive(),
      quotaText: z.string().trim().max(200).nullable().default(null),
      hubStatusText: z.string().trim().max(60).nullable().default(null),
    }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = members.find((row) => row.id === args.memberId);
      if (!member) throw new Error("找不到这位成员");
      const [updated] = await db
        .update(schema.members)
        .set({
          quotaText: args.quotaText,
          hubStatusText: args.hubStatusText,
          syncedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("同步信息没能保存");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),
  saveMemberApiKey: defineAction({
    description:
      "为一位已接入的外部座位（DeepSeek/GLM/OpenAI/Gemini/生图座位）保存 API 直连 Key：只输入一次，服务端用可靠的 legacy/DB 密钥 AES-GCM 加密保存（禁止宿主密钥密文）、永不回显，并绑定该座位当前接口地址（地址改到别处后已存 Key 不会发过去）。保存前真实调用模型列表验证 Key；落库后当场重新读出并解密回读与输入比对，回读通过且 apiDirect=true 才报成功，覆盖清除旧的宿主密钥孤儿密文。保存后 @它由空间后端直连并行调用，不经总管中转。可同时设置推理程度 apiReasoningEffort（默认 high，思考开）。",
    privileged: [privileged.apiHttp, privileged.secretCrypto],
    request: z.object({
      memberId: z.number().int().positive(),
      apiKey: z.string().trim().min(8, "API Key 太短，请确认粘贴完整").max(500),
      apiReasoningEffort: z.enum(["low", "medium", "high"]).default("high"),
    }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = resolveMember(members, args.memberId);
      if (!member) throw new Error("找不到这位成员，可能已被删除");
      if (!isExternalConnected(member)) {
        throw new Error(
          `${vendorName(member)} 不是已接入的外部座位，不能填直连 Key（Muse 座位走 Hub 直连）`,
        );
      }
      const endpoint = normalizeEndpoint(member.endpointUrl);
      if (!endpoint || !/^https:\/\//i.test(endpoint)) {
        throw new Error(
          `${vendorName(member)} 还没有 https 接口地址，先在成员编辑里填好接口地址再保存 Key`,
        );
      }
      // Prove the key works before keeping it (same discipline as Hub
      // connect): list models with it. The key itself never appears in
      // errors or logs.
      const probe = await apiHttpCall(ctx, {
        url: modelsUrl(member),
        method: "GET",
        apiKey: args.apiKey,
        timeoutMs: 30_000,
        allowedHost: endpointHostOf(member),
      }).catch((error: unknown) => {
        throw new Error(
          error instanceof DirectError
            ? `Key 没保存：${error.message}`
            : "Key 没保存：验证时连不上接口，请稍后再试",
        );
      });
      if (probe.status < 200 || probe.status >= 300) {
        throw new Error(
          `Key 没保存：${apiErrorDetail(probe.status, probe.bodyText, args.apiKey)}`,
        );
      }
      // 新密文一律 fresh legacy/DB 密钥（与另外 5 个正常座位一致），
      // 禁止再写宿主密钥密文，也不用旧座位的加密密钥：重填必须
      // 彻底覆盖孤儿记录。落库前先解密比对，落库后再从 DB 重新
      // 读出解密回读；任一步不过都不报成功，并恢复旧凭据字段
      // （旧孤儿继续走总管中转，不会误报直连）。
      const encrypted = await encryptSecret(args.apiKey, null);
      if (encrypted.key === HOST_KEY_MARKER) {
        throw new Error("Key 没保存：加密路径异常，请再试一次");
      }
      const preReadback = await decryptSecret(
        encrypted.cipher,
        encrypted.iv,
        encrypted.key,
      ).catch(() => null);
      if (preReadback !== args.apiKey) {
        throw new Error("Key 没保存：加密后解密回读验证没通过，请再试一次");
      }
      const previous = {
        apiKeyCipher: member.apiKeyCipher,
        apiKeyIv: member.apiKeyIv,
        apiKeyEncKey: member.apiKeyEncKey,
        apiKeyEndpointUrl: member.apiKeyEndpointUrl,
        apiReasoningEffort: member.apiReasoningEffort,
        apiDirectLastError: member.apiDirectLastError,
      };
      const [updated] = await db
        .update(schema.members)
        .set({
          apiKeyCipher: encrypted.cipher,
          apiKeyIv: encrypted.iv,
          apiKeyEncKey: encrypted.key,
          apiKeyEndpointUrl: endpoint,
          apiReasoningEffort: args.apiReasoningEffort,
          // 存 Key 时的模型列表验证不算真实调用成功：apiDirectLastOkAt
          // 只由真实直连回复写，健康文案据此区分「Key 已验证 · 未
          // 真实调用」与「最近一次成功」。
          apiDirectLastError: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("Key 没能保存，请再试一次");
      const [reread] = await db
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, member.id))
        .limit(1);
      let readbackOk = false;
      if (
        reread &&
        reread.apiKeyCipher &&
        reread.apiKeyIv &&
        reread.apiKeyEncKey &&
        reread.apiKeyEncKey !== HOST_KEY_MARKER &&
        isApiDirectReady(reread)
      ) {
        const plain = await decryptSecret(
          reread.apiKeyCipher,
          reread.apiKeyIv,
          reread.apiKeyEncKey,
        ).catch(() => null);
        readbackOk = plain === args.apiKey;
      }
      if (!reread || !readbackOk) {
        await db
          .update(schema.members)
          .set({ ...previous, updatedAt: new Date() })
          .where(eq(schema.members.id, member.id));
        throw new Error(
          "Key 没保存：落库后解密回读验证没通过，已恢复保存前状态，请再填一次",
        );
      }
      ctx.invalidateQueries();
      return { member: toMember(reread) };
    },
  }),

  clearMemberApiKey: defineAction({
    description:
      "清除一位外部座位保存的 API 直连 Key（服务端加密副本一并删掉）；清除后 @它回到总管中转调用。",
    request: z.object({ memberId: z.number().int().positive() }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = resolveMember(members, args.memberId);
      if (!member) throw new Error("找不到这位成员，可能已被删除");
      const [updated] = await db
        .update(schema.members)
        .set({
          apiKeyCipher: null,
          apiKeyIv: null,
          apiKeyEncKey: null,
          apiKeyEndpointUrl: null,
          apiDirectLastError: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("Key 没能清除，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),


  saveSearchKey: defineAction({
    description:
      "保存联网搜索 Key（Tavily 或 Brave 任一）：指挥台填一次，保存前真实搜索一次验证，通过才 legacy AES-GCM 加密存服务端并解密回读比对、永不回显。填好后开启「联网/工具」的外部文本座位可自主调用 web_search 联网查资料；没填时 web_search 明确不可用并提示填 Key，不假装联网。",
    privileged: [privileged.apiHttp, privileged.secretCrypto],
    request: z.object({
      provider: z.enum(["tavily", "brave"]),
      apiKey: z.string().trim().min(8, "搜索 Key 太短，请确认粘贴完整").max(500),
    }),
    response: z.object({
      searchProvider: z.enum(["", "tavily", "brave"]),
      searchKeySaved: z.boolean(),
      searchLastOkAt: z.string().nullable(),
      searchLastError: z.string().nullable(),
    }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      // 先真实搜索验证（1 条结果），通不过不保存。
      await runWebSearch(ctx, "test", 1, {
        provider: args.provider,
        apiKey: args.apiKey,
      }).catch((error: unknown) => {
        throw new Error(
          error instanceof DirectError
            ? `搜索 Key 没保存：${error.message}`
            : "搜索 Key 没保存：验证时连不上搜索服务，请稍后再试",
        );
      });
      const encrypted = await encryptSecret(args.apiKey, null);
      if (encrypted.key === HOST_KEY_MARKER) {
        throw new Error("搜索 Key 没保存：加密路径异常，请再试一次");
      }
      const preReadback = await decryptSecret(
        encrypted.cipher,
        encrypted.iv,
        encrypted.key,
      ).catch(() => null);
      if (preReadback !== args.apiKey) {
        throw new Error("搜索 Key 没保存：加密后解密回读验证没通过，请再试一次");
      }
      const db = ctx.db<typeof schema>();
      const existing = await loadToolConfig(ctx);
      const values = {
        searchProvider: args.provider,
        searchKeyCipher: encrypted.cipher,
        searchKeyIv: encrypted.iv,
        searchKeyEncKey: encrypted.key,
        searchLastOkAt: new Date(),
        searchLastError: null,
        updatedAt: new Date(),
      };
      if (existing) {
        await db
          .update(schema.toolConfig)
          .set(values)
          .where(eq(schema.toolConfig.id, 1));
      } else {
        await db.insert(schema.toolConfig).values({ id: 1, ...values });
      }
      const reread = await loadToolConfig(ctx);
      const readback =
        reread?.searchKeyCipher && reread.searchKeyIv && reread.searchKeyEncKey
          ? await decryptSecret(
              reread.searchKeyCipher,
              reread.searchKeyIv,
              reread.searchKeyEncKey,
            ).catch(() => null)
          : null;
      if (!reread || readback !== args.apiKey) {
        throw new Error("搜索 Key 没保存：落库后解密回读验证没通过，请再填一次");
      }
      ctx.invalidateQueries();
      return toolConfigStatus(ctx);
    },
  }),

  clearSearchKey: defineAction({
    description:
      "清除已保存的联网搜索 Key；清除后 web_search 工具不可用（fetch_url/current_time/search_session_history 不受影响）。",
    request: z.object({}),
    response: z.object({
      searchProvider: z.enum(["", "tavily", "brave"]),
      searchKeySaved: z.boolean(),
      searchLastOkAt: z.string().nullable(),
      searchLastError: z.string().nullable(),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      await ctx
        .db<typeof schema>()
        .update(schema.toolConfig)
        .set({
          searchProvider: "",
          searchKeyCipher: null,
          searchKeyIv: null,
          searchKeyEncKey: null,
          searchLastError: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.toolConfig.id, 1));
      ctx.invalidateQueries();
      return toolConfigStatus(ctx);
    },
  }),

  executeTool: defineAction({
    description:
      "在空间后端真实执行一个只读智能体工具并返回给模型的结果文本：web_search（联网搜索，需已在指挥台填 Tavily/Brave Key，没填明确返回不可用）、fetch_url（读 https 网页正文，SSRF 防护）、current_time（当前时间）、search_session_history（查本会话旧消息原文）、calculator（安全表达式求值）、weather（Open-Meteo 免费天气）、exchange_rate（Frankfurter 欧洲央行参考汇率）、translate（MyMemory 机翻对照，额度用完如实标注不可用）、unit_convert（单位换算）、date_calc（日期计算）。全部只读无副作用。供总管中转时使用：toolsEnabled 的消息调用外部模型带 toolDefinitions，模型返回 tool_calls 后逐个用本 action 执行、结果以 tool 角色回喂继续循环（上限 6 步），轨迹经 postMemberMessage 的 toolTrace 写回。直连座位由后端自动循环，不需要手动调。",
    privileged: [privileged.apiHttp, privileged.secretCrypto],
    request: z.object({
      sessionId: z.number().int().positive(),
      messageId: z.number().int().positive().nullable().default(null),
      revision: z.number().int().positive().nullable().default(null),
      executionId: z.number().int().positive().nullable().default(null),
      tool: z.enum([
        "web_search",
        "fetch_url",
        "current_time",
        "search_session_history",
        "calculator",
        "weather",
        "exchange_rate",
        "translate",
        "unit_convert",
        "date_calc",
      ]),
      args: z
        .object({
          query: z.string().max(500).optional(),
          url: z.string().max(2000).optional(),
          timezone: z.string().max(80).optional(),
          max_results: z.number().int().min(1).max(8).optional(),
          limit: z.number().int().min(1).max(8).optional(),
          expression: z.string().max(500).optional(),
          city: z.string().max(80).optional(),
          days: z.number().int().min(1).max(7).optional(),
          from: z.string().max(40).optional(),
          to: z.string().max(40).optional(),
          amount: z.number().finite().min(-1e12).max(1e12).optional(),
          text: z.string().max(500).optional(),
          value: z.number().finite().min(-1e12).max(1e12).optional(),
          operation: z.string().max(20).optional(),
          date: z.string().max(20).optional(),
          other_date: z.string().max(20).optional(),
          unit: z.string().max(20).optional(),
        })
        .default({}),
    }),
    response: z.object({
      ok: z.boolean(),
      text: z.string(),
      durationMs: z.number(),
    }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      const session = await loadSession(ctx, args.sessionId);
      if (!session.toolsEnabled) throw new Error("这个会话的联网/工具开关已关闭，工具调用被拒绝。");
      if (args.executionId !== null) {
        const db = ctx.db<typeof schema>();
        const [exec] = await db.select().from(schema.messageExecutions).where(eq(schema.messageExecutions.id, args.executionId)).limit(1);
        if (!exec || exec.sessionId !== args.sessionId || !exec.toolsEnabled || !["pending", "processing"].includes(exec.status)) throw new Error("这次工具调用没有有效的执行授权（已取消/旧修订/工具未开启）。");
        if (args.messageId !== null && exec.userMessageId !== args.messageId) throw new Error("工具授权与消息不匹配。");
        if (args.revision !== null && exec.revision !== args.revision) throw new Error("工具授权属于旧修订，已拒绝。");
      } else if (args.messageId !== null) {
        const db = ctx.db<typeof schema>();
        const [msg] = await db.select().from(schema.messages).where(eq(schema.messages.id, args.messageId)).limit(1);
        if (!msg || msg.sessionId !== args.sessionId || !msg.toolsEnabled) throw new Error("这条消息发送时未开启工具，工具调用被拒绝。");
        if (args.revision !== null && (msg.revision ?? 1) !== args.revision) throw new Error("工具调用属于旧修订，已拒绝。");
      }
      const started = Date.now();
      const outcome = await executeAgentTool(ctx, args.sessionId, {
        id: "relay",
        name: args.tool,
        args: { ...args.args },
        argsRaw: JSON.stringify(args.args),
      });
      return {
        ok: outcome.ok,
        text: outcome.text,
        durationMs: Date.now() - started,
      };
    },
  }),

  setMemberReasoningEffort: defineAction({
    description:
      "设置一位外部座位 API 直连的推理程度（low 求快关思考 / medium / high 思考开高推理，默认 high）；下一次直连调用生效。",
    request: z.object({
      memberId: z.number().int().positive(),
      apiReasoningEffort: z.enum(["low", "medium", "high"]),
    }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = resolveMember(members, args.memberId);
      if (!member) throw new Error("找不到这位成员，可能已被删除");
      const [updated] = await db
        .update(schema.members)
        .set({
          apiReasoningEffort: args.apiReasoningEffort,
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("推理程度没能保存，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),

  saveSkill: defineAction({
    description:
      "新增或修改一个 Skills 技能包（id 不传为新增）：kind=skill 是给外部文本座位的做事方法（名称/描述/触发词/结构化指令，发送时按触发词自动匹配或 /skill 手动指定，指令注入 system；Muse 座位自带技能不加载）；kind=pipeline 是把一条接力流水线句式存成模板（pipelineTemplate 为原始 @ 句式，复用时填回输入框）。名称唯一。指挥台「技能包」与接力预览「存为模板」都走这里。",
    request: z.object({
      id: z.number().int().positive().nullable().default(null),
      name: z.string().trim().min(1, "请填写技能名称").max(40),
      description: z.string().trim().max(200).default(""),
      triggers: z.array(z.string().trim().min(1).max(40)).max(24).default([]),
      instructions: z.string().trim().max(6000).default(""),
      kind: z.enum(["skill", "pipeline"]).default("skill"),
      pipelineTemplate: z.string().trim().max(4000).default(""),
      enabled: z.boolean().default(true),
    }),
    response: z.object({ skill: skillSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const skills = await loadSkills(ctx);
      const nameTaken = skills.some(
        (skill) => skill.name === args.name && skill.id !== args.id,
      );
      if (nameTaken) {
        throw new Error(`已经有一个叫「${args.name}」的技能了，换个名字`);
      }
      if (args.kind === "skill" && !args.instructions) {
        throw new Error("技能指令不能为空：写清这个技能让模型怎么做事");
      }
      if (args.kind === "pipeline" && !args.pipelineTemplate) {
        throw new Error("流水线模板不能为空");
      }
      const values = {
        name: args.name,
        description: args.description,
        triggers: JSON.stringify(
          [...new Set(args.triggers.map((entry) => entry.trim()).filter(Boolean))],
        ),
        instructions: args.instructions,
        kind: args.kind,
        pipelineTemplate: args.pipelineTemplate,
        enabled: args.enabled,
        updatedAt: new Date(),
      };
      let saved: SkillRow | undefined;
      if (args.id !== null) {
        const existing = skills.find((skill) => skill.id === args.id);
        if (!existing) throw new Error("找不到这个技能，可能已被删除");
        [saved] = await db
          .update(schema.skills)
          .set(values)
          .where(eq(schema.skills.id, args.id))
          .returning();
      } else {
        const maxSort = skills.reduce(
          (max, skill) => Math.max(max, skill.sortOrder),
          -1,
        );
        [saved] = await db
          .insert(schema.skills)
          .values({ ...values, isBuiltin: false, sortOrder: maxSort + 1 })
          .returning();
      }
      if (!saved) throw new Error("技能没能保存，请再试一次");
      ctx.invalidateQueries();
      return { skill: toSkill(saved) };
    },
  }),

  toggleSkill: defineAction({
    description:
      "启用或停用一个技能包/流水线模板：停用的技能不再自动匹配、/skill 也指定不了，模板不再出现在命令面板；已发送消息的技能快照不受影响。",
    request: z.object({
      id: z.number().int().positive(),
      enabled: z.boolean(),
    }),
    response: z.object({ skill: skillSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadSkills(ctx);
      const [updated] = await db
        .update(schema.skills)
        .set({ enabled: args.enabled, updatedAt: new Date() })
        .where(eq(schema.skills.id, args.id))
        .returning();
      if (!updated) throw new Error("找不到这个技能，可能已被删除");
      ctx.invalidateQueries();
      return { skill: toSkill(updated) };
    },
  }),

  deleteSkill: defineAction({
    description:
      "删除一个技能包或流水线模板（内置技能删掉不会自动恢复）。历史消息上的技能名快照与发送预览里的指令块保留，不影响已发内容。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await loadSkills(ctx);
      const deleted = await db
        .delete(schema.skills)
        .where(eq(schema.skills.id, args.id))
        .returning({ id: schema.skills.id });
      if (deleted.length === 0) {
        throw new Error("找不到这个技能，可能已被删除");
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  verifyDirectCredentials: defineAction({
    description:
      "统一验证全部已填 Key 外部座位的直连凭据解密路径：逐座位在服务端解密已保存的 Key（只验证能解开，绝不调用任何 API、不消耗余额、Key 本体永不返回）。legacy 座位保持 legacy 不动；host 座位若当场能解开，立即转存 legacy 并解密回读验证后才恢复直连，解不开的保持总管中转、需用户在指挥台重新填一次 Key（保存路径已改 legacy+回读）。返回每座位 storage（host/legacy）、ok、migrated 与失败原因。",
    privileged: [privileged.secretCrypto],
    request: z.object({}),
    response: z.object({
      seats: z.array(
        z.object({
          memberId: z.number(),
          name: z.string(),
          storage: z.enum(["host", "legacy"]),
          ok: z.boolean(),
          migrated: z.boolean(),
          error: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const seats = members.filter(
        (member) =>
          isExternalConnected(member) && !member.hidden && apiKeySaved(member),
      );
      const results: {
        memberId: number;
        name: string;
        storage: "host" | "legacy";
        ok: boolean;
        migrated: boolean;
        error: string | null;
      }[] = [];
      // 逐个串行验证：宿主密钥首次创建不并发，迁移也一位一位来。
      for (const member of seats) {
        const storage =
          member.apiKeyEncKey === HOST_KEY_MARKER ? "host" : "legacy";
        try {
          const plain = await decryptSecretSmart(
            ctx,
            member.apiKeyCipher ?? "",
            member.apiKeyIv ?? "",
            member.apiKeyEncKey ?? "",
          );
          let migrated = false;
          if (storage === "host") {
            // 宿主密文这次能解开也不可信（跨调用不持久）：当场转存
            // legacy 并从 DB 解密回读，回读通过才算恢复直连；
            // 转存失败就如实报失败、继续走总管中转。
            const next = await encryptSecret(plain, null);
            await db
              .update(schema.members)
              .set({
                apiKeyCipher: next.cipher,
                apiKeyIv: next.iv,
                apiKeyEncKey: next.key,
                apiDirectLastError: null,
                updatedAt: new Date(),
              })
              .where(eq(schema.members.id, member.id));
            const [reread] = await db
              .select()
              .from(schema.members)
              .where(eq(schema.members.id, member.id))
              .limit(1);
            const readback =
              reread?.apiKeyCipher && reread.apiKeyIv && reread.apiKeyEncKey
                ? await decryptSecret(
                    reread.apiKeyCipher,
                    reread.apiKeyIv,
                    reread.apiKeyEncKey,
                  ).catch(() => null)
                : null;
            if (!reread || readback !== plain || !isApiDirectReady(reread)) {
              throw new Error(
                "宿主密文转存后解密回读没通过，仍走总管中转，请在指挥台重新填一次 Key",
              );
            }
            migrated = true;
          } else if (member.apiDirectLastError?.includes("解不开")) {
            await db
              .update(schema.members)
              .set({ apiDirectLastError: null, updatedAt: new Date() })
              .where(eq(schema.members.id, member.id));
          }
          results.push({
            memberId: member.id,
            name: vendorName(member),
            storage: migrated ? "legacy" : storage,
            ok: true,
            migrated,
            error: null,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "保存的凭据解不开";
          await db
            .update(schema.members)
            .set({
              apiDirectLastError: message,
              apiDirectLastFailAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(schema.members.id, member.id));
          results.push({
            memberId: member.id,
            name: vendorName(member),
            storage,
            ok: false,
            migrated: false,
            error: message,
          });
        }
      }
      ctx.invalidateQueries();
      return { seats: results };
    },
  }),

  syncDirect: defineAction({
    description:
      "执行等待中的 API 直连派发并发出到期的服务端排队消息：认领已填 Key 座位的待调用消息并行调用各家 API（原生多轮 role 发送，思考开、推理默认 high），谁先回复谁先以该成员身份写回原会话；直连凭据解不开或被 SSRF/DNS 网络守卫误杀时自动改走总管中转并通知总管，其他失败如实写系统提示，用户可改走总管中转重试。派发与前端轮询解耦：发送后后台立即执行，另有每分钟定时任务调用本 action，关页面也能跑完并把排队消息按顺序发出；前端打开时 2 秒轮询照常加速。",
    privileged: [privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubHttp, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({}),
    response: z.object({
      executed: z.number(),
      succeeded: z.number(),
      failed: z.number(),
      queuedSent: z.number().default(0),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      // 生图重生后台队列兜底认领（不阻塞本请求）。
      kickImageRegenJobs(ctx);
      await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
  await advancePlans(ctx).catch(backgroundError("计划推进", 0));
      await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
      const first = await runDirectDispatches(ctx);
      const queuedSent = await flushQueuedSends(ctx).catch(backgroundError("排队发送发出", 0));
      const second =
        queuedSent > 0
          ? await runDirectDispatches(ctx)
          : { executed: 0, succeeded: 0, failed: 0 };
      return {
        executed: first.executed + second.executed,
        succeeded: first.succeeded + second.succeeded,
        failed: first.failed + second.failed,
        queuedSent,
      };
    },
  }),

  saveHubConfig: defineAction({
    description:
      "保存 Hub 直连设置：Hub 地址、管理员用户名与密码（密码只输入一次，服务端加密保存、永不回显；留空表示沿用已保存的密码）。保存前会真实测试健康检查、登录、成员与频道列表，全部通过才算接通；接通后 @ Muse 成员直达 Hub，不再经总管传话。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      baseUrl: z.string().trim().min(1, "请填写 Hub 地址").max(500),
      username: z.string().trim().min(1).max(64).default("admin"),
      password: z.string().max(128).default(""),
    }),
    response: z.object({
      hub: hubStatusSchema,
      matchedAgents: z.array(z.string()),
    }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      const members = await loadMembers(ctx);
      let agents: HubAgent[];
      try {
        const result = await connectHub(ctx, args);
        agents = result.agents;
      } catch (error) {
        throw new Error(await noteHubError(ctx, error));
      }
      const matchedAgents = members
        .filter((member) => isClaudeSeat(member))
        .filter((member) => hubAgentForMember(agents, member))
        .map((member) => seatLabel(member));
      // First sync right away so cards/approvals/tasks are real.
      await syncHubConsole(ctx).catch(async (error) => {
        await noteHubError(ctx, error);
      });
      ctx.invalidateQueries();
      return { hub: await hubStatus(ctx), matchedAgents };
    },
  }),

  disconnectHub: defineAction({
    description:
      "断开 Hub 直连：清除服务端保存的管理员密码与登录令牌（地址保留）。断开后 @ Muse 成员回到由总管转发的旧方式。",
    request: z.object({}),
    response: z.object({ hub: hubStatusSchema }),
    async handler(ctx) {
      await ensureSeed(ctx);
      await disconnectHub(ctx);
      ctx.invalidateQueries();
      return { hub: await hubStatus(ctx) };
    },
  }),

  repairHubFollowUpReplies: defineAction({
    description:
      "恢复被误折成「旧版本」的同轮后续消息：旧版首条回复结算执行后，同一轮的后续文字/附件被判迟到折叠。只恢复能确证是同轮后续的（问题未编辑、执行已 replied 且未被新执行取代、Hub 派发已 done 并绑定该执行、已有正常首条回复），真迟到（编辑/停止/被取代）与判定不了的不动；重复折叠只恢复一条、副本删除，误报的系统说明一并清除。幂等，syncHub 也会节流自愈。",
    request: z.object({}),
    response: z.object({
      recovered: z.number(),
      recoveredMessageIds: z.array(z.number()),
      removedDuplicates: z.number(),
      skipped: z.number(),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      return repairMisFoldedHubFollowUps(ctx);
    },
  }),

  syncHub: defineAction({
    description:
      "与 Hub 直连同步一次：拉取被 @ 成员的真实回复（含回复带的图片/文件附件，转存进空间存储绑到回复消息；历史回复丢的附件也会补拉）写回各自会话；成员一轮多条（过程话、用工具后的结论、附件各一条）持续跟随补入原会话直到下一派发/真人新消息/生成失败划界或静默超时，被抢进 1v1 的结论搬回原会话；Hub 里生成失败会立即结算并说明原因，超时后迟到的回复自动补入原会话；Wang 在 Hub 单聊里直接与成员的往来、成员主动推送同步进各自 1v1 会话（新成员入座后全部未同步往来一并补入，定时任务通知不导入）；并刷新成员在线状态/额度、审批中心与任务看板。前端在打开空间、打开指挥台或审批抽屉时立即调用，之后定时调用（右侧审批面板靠它自动出现新审批）；Hub 未配置时直接返回 configured=false，离线或密码错误时如实返回 error，不伪造数据。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({ console: z.boolean().default(false) }),
    response: z.object({
      configured: z.boolean(),
      repliesLanded: z.number(),
      error: z.string().nullable(),
      hub: hubStatusSchema,
    }),
    async handler(ctx, args) {
      await ensureSeed(ctx);
      const config = await loadHubConfig(ctx);
      if (!hubConfigured(config)) {
        await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
        await advancePlans(ctx).catch(backgroundError("计划推进", 0));
        await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
        return {
          configured: false,
          repliesLanded: 0,
          error: null,
          hub: await hubStatus(ctx),
        };
      }
      let repliesLanded = 0;
      let mediaRepaired = 0;
      let error: string | null = null;
      // 回流优先（2026-12-20 实测回流中位 12.5s）：先拉回复
      // 落地，再推进链/计划/讨论（下一步派发吃到刚落地的回复，
      // 不等下一轮）；入站扫描/附件补拉/媒体自愈这类重活尾巴
      // 有在途派发时 defer 到空闲轮（前端空闲 30 秒轮询 + 每
      // 分钟定时同步兜底），不占等待期的同步轮次。回复同步
      // 本身失败时推进照常跑（外部座位链不被 Hub 健康拖住）。
      let awaiting = 0;
      let syncError: unknown = null;
      try {
        const result = await syncHubReplies(ctx);
        repliesLanded = result.landed;
        awaiting = result.awaiting;
      } catch (replyError) {
        syncError = replyError;
      }
      await advanceChains(ctx).catch(backgroundError("链式流水线推进", 0));
      await advancePlans(ctx).catch(backgroundError("计划推进", 0));
      await advanceDiscussions(ctx).catch(backgroundError("讨论推进", 0));
      try {
        if (syncError) throw syncError;
        if (awaiting === 0) {
          // Hub 单聊入站：Wang 在 Hub 里直接与成员的往来、成员
          // 主动推送同步进各自 1v1 会话（新成员全部未同步往来
          // 一并补入）。入站失败不挡已落地回复，下次同步再试。
          repliesLanded += await syncHubInbound(ctx).catch(backgroundError("Hub 入站同步", 0));
          // 历史回复丢的附件补拉（已检查过的派发不会反复扫）。
          await backfillHubAttachments(ctx).catch(() => 0);
          await cleanupResolvedHubAttachmentNotes(ctx).catch(() => 0);
          // 旧版文本解码损坏的视频/音频/PDF 附件自愈重拉。
          mediaRepaired = await repairCorruptedHubMediaAttachments(ctx).catch(
            backgroundError("损坏媒体附件自愈", 0),
          );
        }
        // Hub 回复齐了的会话，把服务端排队的下一条发出去（关页
        // 面时靠每分钟定时 syncHub/syncDirect 兜底）。
        const queuedSent = await flushQueuedSends(ctx).catch(backgroundError("排队发送发出", 0));
        if (queuedSent > 0) {
          await runDirectDispatches(ctx).catch(backgroundError("直连派发执行", undefined));
        }
        // Console facts are heavier (quota calls); refresh them when
        // asked, or at most every 30s in the background — frequent
        // enough that a new Hub approval card lands in the right-hand
        // panel within about half a minute. 等待期也照常刷：审批
        // 卡常常正是生成卡住的原因，不能 defer。
        const lastSync = config?.lastSyncAt?.getTime() ?? 0;
        if (args.console || Date.now() - lastSync > 30_000) {
          await syncHubConsole(ctx);
        }
      } catch (caught) {
        error = await noteHubError(ctx, caught);
      }
      if (repliesLanded > 0 || mediaRepaired > 0) ctx.invalidateQueries();
      return {
        configured: true,
        repliesLanded,
        error,
        hub: await hubStatus(ctx),
      };
    },
  }),

  diagnoseHubInbound: defineAction({
    description:
      "供总管 agent 诊断 Hub 回复没接收进空间的问题（只读、不发消息、不烧额度）：列出 Hub 全部频道（群聊与各成员单聊），给出每个频道最近消息摘录，并附全频道消息清单 allMessages（每条的 id/发送者/主动推送标记/附件数/派发标记/失败指向，至多最近 1000 条）供与空间消息逐条对账，定位回复落在哪个频道、是否绑定空间派发、有没有丢失或串话。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      channels: z.array(
        z.object({
          id: z.number(),
          slug: z.string(),
          name: z.string(),
          channelType: z.string(),
          dmAgentId: z.number().nullable(),
          memberAgentIds: z.array(z.number()),
          recentMessages: z.array(
            z.object({
              id: z.number(),
              senderType: z.string(),
              senderId: z.number().nullable(),
              senderName: z.string(),
              msgType: z.string(),
              metaKeys: z.array(z.string()),
              createdAt: z.string(),
              snippet: z.string(),
            }),
          ),
          totalMessages: z.number(),
          allMessages: z.array(
            z.object({
              id: z.number(),
              senderType: z.string(),
              senderId: z.number().nullable(),
              createdAt: z.string(),
              proactivePush: z.boolean(),
              attachmentCount: z.number(),
              dispatchMarkerId: z.number().nullable(),
              retryMessageId: z.number().nullable(),
              failedAgentId: z.number().nullable(),
              snippet: z.string(),
            }),
          ),
        }),
      ),
      error: z.string().nullable(),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      const config = await loadHubConfig(ctx);
      if (!hubConfigured(config)) {
        return { configured: false, channels: [], error: null };
      }
      try {
        const page = await hubCall<{ items: HubChannel[] }>(
          ctx,
          "/api/channels?page=1&page_size=100",
          {},
          "读取 Hub 频道",
        );
        const channels = [];
        for (const channel of page.items ?? []) {
          // 从频道第一条分页走到尾（fetchHubChannelMessages
          // 处理省略 after_id 只给最近 100 条的坑），保留最后
          // 12 条看清最近往来，allMessages 给全量对账。
          const items = await fetchHubChannelMessages(ctx, channel.id, 0, 30);
          channels.push({
            id: channel.id,
            slug: channel.slug ?? "",
            name: channel.name ?? "",
            channelType: channel.channel_type ?? "",
            dmAgentId: channel.dm_agent_id ?? null,
            memberAgentIds: (channel.members ?? []).map(
              (member) => member.agent_id,
            ),
            recentMessages: items.slice(-12).map((item) => ({
              id: item.id,
              senderType: item.sender_type ?? "",
              senderId: item.sender_id ?? null,
              senderName: item.sender_name ?? "",
              msgType: item.msg_type ?? "",
              metaKeys: item.meta ? Object.keys(item.meta) : [],
              createdAt: item.created_at ?? "",
              snippet: item.content.replace(/\s+/g, " ").slice(0, 160),
            })),
            totalMessages: items.length,
            // 全量清单供逐条对账：空间里每条 hub:<channel>:<id>
            // 来源消息与每条派发绑定都应能在这里找到对应行；
            // 反过来这里的 agent 消息若空间没有，要能说清是
            // 机器推送/主动推送/已被划界排除还是真丢失。
            allMessages: items.slice(-1000).map((item) => {
              const marker = item.content.match(/RT-DISPATCH-(\d+)/);
              return {
                id: item.id,
                senderType: item.sender_type ?? "",
                senderId: item.sender_id ?? null,
                createdAt: item.created_at ?? "",
                proactivePush: Boolean(item.meta?.proactive_push),
                attachmentCount: hubAttachmentRefs(item).length,
                dispatchMarkerId: marker ? Number(marker[1]) : null,
                retryMessageId: hubMetaNumber(item, "retry_message_id"),
                failedAgentId: hubMetaNumber(item, "failed_agent_id"),
                snippet: item.content.replace(/\s+/g, " ").slice(0, 80),
              };
            }),
          });
        }
        return { configured: true, channels, error: null };
      } catch (error) {
        return {
          configured: true,
          channels: [],
          error: await noteHubError(ctx, error),
        };
      }
    },
  }),

  auditDirectLatency: defineAction({
    description:
      "供总管 agent 做直连座位延迟分布测量（只读现有记录、不调用任何模型、不烧额度）：按外部座位统计 api-direct 回复的样本量、总耗时中位/p90（durationMs 口径为认领后解密+组装+API 调用+工具循环到定稿，不含排队等待；首字延迟无记录）、输入/输出 token 量级、输入量级分桶耗时、实际调用工具与未调用的差异、带图与不带图差异、模型分拆、排队等待（派发落行到认领，仅一次认领样本）、直连派发状态计数。Wang 问直连为什么慢、先测分布再优化时跑这个。",
    request: z.object({}),
    response: z.object({
      checkedAt: z.string(),
      seats: z.array(
        z.object({
          memberId: z.number(),
          name: z.string(),
          providerType: z.string(),
          endpointHost: z.string(),
          reasoningEffort: z.string(),
          samples: z.number(),
          durationMedianMs: z.number().nullable(),
          durationP90Ms: z.number().nullable(),
          durationMeanMs: z.number().nullable(),
          inputTokensSamples: z.number(),
          inputTokensMedian: z.number().nullable(),
          inputTokensP90: z.number().nullable(),
          outputTokensMedian: z.number().nullable(),
          byInputBucket: z.array(
            z.object({
              bucket: z.string(),
              samples: z.number(),
              durationMedianMs: z.number().nullable(),
            }),
          ),
          toolsUsedSamples: z.number(),
          toolsUsedDurationMedianMs: z.number().nullable(),
          toolStepsMedian: z.number().nullable(),
          noToolsSamples: z.number(),
          noToolsDurationMedianMs: z.number().nullable(),
          withImageSamples: z.number(),
          withImageDurationMedianMs: z.number().nullable(),
          withoutImageSamples: z.number(),
          withoutImageDurationMedianMs: z.number().nullable(),
          byModel: z.array(
            z.object({
              model: z.string(),
              samples: z.number(),
              durationMedianMs: z.number().nullable(),
              durationP90Ms: z.number().nullable(),
            }),
          ),
          queueWaitSamples: z.number(),
          queueWaitMedianMs: z.number().nullable(),
          queueWaitP90Ms: z.number().nullable(),
          dispatchStatusCounts: z.record(z.string(), z.number()),
          relaySamples: z.number(),
          relayDurationMedianMs: z.number().nullable(),
        }),
      ),
      notes: z.array(z.string()),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      const db = ctx.db<typeof schema>();
      const percentile = (values: number[], q: number): number | null => {
        if (values.length === 0) return null;
        const sorted = [...values].sort((a, b) => a - b);
        const index = Math.min(
          sorted.length - 1,
          Math.max(0, Math.ceil(q * sorted.length) - 1),
        );
        return Math.round(sorted[index] ?? 0);
      };
      const median = (values: number[]) => percentile(values, 0.5);
      const memberRows = await db.select().from(schema.members);
      const seats = memberRows.filter(
        (member) =>
          member.kind === "ai" &&
          member.providerType !== "muse" &&
          member.providerType !== "user",
      );
      const replyRows = await db
        .select({
          id: schema.messages.id,
          memberId: schema.messages.memberId,
          senderModel: schema.messages.senderModel,
          replyToId: schema.messages.replyToId,
          durationMs: schema.messages.durationMs,
          route: schema.messages.route,
          usageInputTokens: schema.messages.usageInputTokens,
          usageOutputTokens: schema.messages.usageOutputTokens,
          toolTrace: schema.messages.toolTrace,
          supersededAt: schema.messages.supersededAt,
        })
        .from(schema.messages)
        .where(eq(schema.messages.senderType, "member"));
      const imageMessageIds = new Set<number>();
      const attachmentRows = await db
        .select({
          messageId: schema.attachments.messageId,
          kind: schema.attachments.kind,
        })
        .from(schema.attachments);
      for (const row of attachmentRows) {
        if (row.kind === "image" && row.messageId !== null) {
          imageMessageIds.add(row.messageId);
        }
      }
      const dispatchRows = await db
        .select({
          memberId: schema.directDispatches.memberId,
          status: schema.directDispatches.status,
          attempts: schema.directDispatches.attempts,
          createdAt: schema.directDispatches.createdAt,
          startedAt: schema.directDispatches.startedAt,
        })
        .from(schema.directDispatches);
      const toolStepsOf = (trace: string): number => {
        if (!trace) return 0;
        try {
          const parsed = JSON.parse(trace) as unknown;
          return Array.isArray(parsed) ? parsed.length : 0;
        } catch {
          return 0;
        }
      };
      const buckets: { label: string; test: (tokens: number) => boolean }[] = [
        { label: "<2k", test: (t) => t < 2_000 },
        { label: "2k-8k", test: (t) => t >= 2_000 && t < 8_000 },
        { label: "8k-20k", test: (t) => t >= 8_000 && t < 20_000 },
        { label: "20k+", test: (t) => t >= 20_000 },
      ];
      const seatStats = seats.map((member) => {
        const mine = replyRows.filter(
          (row) => row.memberId === member.id && row.supersededAt === null,
        );
        const direct = mine.filter(
          (row) => row.route === "api-direct" && row.durationMs !== null,
        );
        const relay = mine.filter(
          (row) => row.route === "relay" && row.durationMs !== null,
        );
        const durations = direct.map((row) => row.durationMs ?? 0);
        const inputs = direct
          .map((row) => row.usageInputTokens)
          .filter((value): value is number => value !== null);
        const outputs = direct
          .map((row) => row.usageOutputTokens)
          .filter((value): value is number => value !== null);
        const withTools = direct.filter(
          (row) => toolStepsOf(row.toolTrace) > 0,
        );
        const withoutTools = direct.filter(
          (row) => toolStepsOf(row.toolTrace) === 0,
        );
        const withImage = direct.filter(
          (row) =>
            row.replyToId !== null && imageMessageIds.has(row.replyToId),
        );
        const withoutImage = direct.filter(
          (row) =>
            row.replyToId === null || !imageMessageIds.has(row.replyToId),
        );
        const modelGroups = new Map<string, number[]>();
        for (const row of direct) {
          const model = row.senderModel || "(未标注)";
          const list = modelGroups.get(model) ?? [];
          list.push(row.durationMs ?? 0);
          modelGroups.set(model, list);
        }
        const myDispatches = dispatchRows.filter(
          (row) => row.memberId === member.id,
        );
        const statusCounts: Record<string, number> = {};
        for (const row of myDispatches) {
          statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
        }
        const queueWaits = myDispatches
          .filter(
            (row) =>
              row.attempts === 1 &&
              row.startedAt !== null &&
              row.status === "done",
          )
          .map(
            (row) =>
              (row.startedAt?.getTime() ?? 0) - row.createdAt.getTime(),
          )
          .filter((value) => value >= 0 && value < 10 * 60_000);
        let endpointHost = "";
        try {
          endpointHost = new URL(
            member.apiKeyEndpointUrl || member.endpointUrl || "",
          ).hostname;
        } catch {
          endpointHost = "";
        }
        return {
          memberId: member.id,
          name: member.name,
          providerType: member.providerType,
          endpointHost,
          reasoningEffort: member.apiReasoningEffort,
          samples: direct.length,
          durationMedianMs: median(durations),
          durationP90Ms: percentile(durations, 0.9),
          durationMeanMs:
            durations.length > 0
              ? Math.round(
                  durations.reduce((sum, value) => sum + value, 0) /
                    durations.length,
                )
              : null,
          inputTokensSamples: inputs.length,
          inputTokensMedian: median(inputs),
          inputTokensP90: percentile(inputs, 0.9),
          outputTokensMedian: median(outputs),
          byInputBucket: buckets.map((bucket) => {
            const rows = direct.filter(
              (row) =>
                row.usageInputTokens !== null &&
                bucket.test(row.usageInputTokens),
            );
            return {
              bucket: bucket.label,
              samples: rows.length,
              durationMedianMs: median(
                rows.map((row) => row.durationMs ?? 0),
              ),
            };
          }),
          toolsUsedSamples: withTools.length,
          toolsUsedDurationMedianMs: median(
            withTools.map((row) => row.durationMs ?? 0),
          ),
          toolStepsMedian: median(
            withTools.map((row) => toolStepsOf(row.toolTrace)),
          ),
          noToolsSamples: withoutTools.length,
          noToolsDurationMedianMs: median(
            withoutTools.map((row) => row.durationMs ?? 0),
          ),
          withImageSamples: withImage.length,
          withImageDurationMedianMs: median(
            withImage.map((row) => row.durationMs ?? 0),
          ),
          withoutImageSamples: withoutImage.length,
          withoutImageDurationMedianMs: median(
            withoutImage.map((row) => row.durationMs ?? 0),
          ),
          byModel: [...modelGroups.entries()]
            .map(([model, values]) => ({
              model,
              samples: values.length,
              durationMedianMs: median(values),
              durationP90Ms: percentile(values, 0.9),
            }))
            .sort((a, b) => b.samples - a.samples),
          queueWaitSamples: queueWaits.length,
          queueWaitMedianMs: median(queueWaits),
          queueWaitP90Ms: percentile(queueWaits, 0.9),
          dispatchStatusCounts: statusCounts,
          relaySamples: relay.length,
          relayDurationMedianMs: median(
            relay.map((row) => row.durationMs ?? 0),
          ),
        };
      });
      return {
        checkedAt: new Date().toISOString(),
        seats: seatStats,
        notes: [
          "durationMs 口径：直连认领后解密+组装+API 调用（含工具循环、流式生成）到定稿；不含发送到认领的排队等待（queueWait 单列）。",
          "首字延迟（TTFT）没有记录：流式增量只落 partialContent/stage，不落首片时间戳，无法从现有记录算。",
          "reasoningEffort 是座位当前设置，不是每条回复的历史快照；历史样本的思考档位无法逐条还原。",
          "工具差异按回复 toolTrace 是否实际调用工具分；开了联网但模型没调工具的样本计入未调用组。",
          "带图判定按被回复的用户消息是否挂图片附件；上下文历史图片也可能随组装发送，该判定只覆盖当条带图。",
          "已作废旧版本（superseded）不计入，避免编辑重生重复计数。",
        ],
      };
    },
  }),

  auditHubSync: defineAction({
    description:
      "供总管 agent 做 Hub 同步对账（只读、不发消息、不烧额度）：把 Hub 全部频道的消息与空间消息、派发绑定逐条比对，只报告差异——成员回复没进空间的（区分真丢失/待跟随补入/按设计不导入的机器推送与群聊无绑定发言）、单聊提问没导入的、派发卡住的（pending 太久/认领残留/失败可迟到补拉但没补/已回复跟随未关门且有未补消息）、绑定串话嫌疑（回复落错会话或错绑问题）、附件没同步的。Wang 说回复断断续续、没接收、重复或串话时先跑这个，再决定修法；全部干净时 issues 为空。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      checkedAt: z.string(),
      channels: z.array(
        z.object({
          id: z.number(),
          slug: z.string(),
          channelType: z.string(),
          totalMessages: z.number(),
          firstMessageId: z.number().nullable(),
          lastMessageId: z.number().nullable(),
          agentMessages: z.number(),
          importedAgentMessages: z.number(),
        }),
      ),
      issues: z.array(
        z.object({
          kind: z.string(),
          channelId: z.number().nullable(),
          hubMessageId: z.number().nullable(),
          dispatchId: z.number().nullable(),
          sessionId: z.number().nullable(),
          detail: z.string(),
        }),
      ),
      issueCounts: z.record(z.string(), z.number()),
      error: z.string().nullable(),
    }),
    async handler(ctx) {
      await ensureSeed(ctx);
      const db = ctx.db<typeof schema>();
      const config = await loadHubConfig(ctx);
      const checkedAt = new Date().toISOString();
      if (!hubConfigured(config)) {
        return {
          configured: false,
          checkedAt,
          channels: [],
          issues: [],
          issueCounts: {},
          error: null,
        };
      }
      type Issue = {
        kind: string;
        channelId: number | null;
        hubMessageId: number | null;
        dispatchId: number | null;
        sessionId: number | null;
        detail: string;
      };
      const issues: Issue[] = [];
      const addIssue = (issue: Issue) => {
        if (issues.length < 200) issues.push(issue);
      };
      try {
        const members = await loadMembers(ctx);
        const agents = await listHubAgents(ctx);
        const generalChannelId = config?.generalChannelId ?? null;
        const page = await hubCall<{ items: HubChannel[] }>(
          ctx,
          "/api/channels?page=1&page_size=100",
          {},
          "读取 Hub 频道",
        );
        const allDispatches = await db.select().from(schema.hubDispatches);
        const spaceHubMessages = await db
          .select()
          .from(schema.messages)
          .where(sql`${schema.messages.sourceKey} LIKE 'hub:%'`);
        const spaceBySourceKey = new Map(
          spaceHubMessages
            .filter((row) => row.sourceKey)
            .map((row) => [row.sourceKey as string, row]),
        );
        const inboundQuestions = await db
          .select({ sourceKey: schema.messages.sourceKey })
          .from(schema.messages)
          .where(sql`${schema.messages.sourceKey} LIKE 'hub-inbound:%'`);
        const inboundKeys = new Set(
          inboundQuestions
            .map((row) => row.sourceKey)
            .filter((key): key is string => Boolean(key)),
        );
        const attachmentRows = await db
          .select({ messageId: schema.attachments.messageId })
          .from(schema.attachments);
        const messagesWithAttachments = new Set(
          attachmentRows
            .map((row) => row.messageId)
            .filter((id): id is number => id !== null),
        );
        // 已回复集合：派发的问题已被该成员回复（中转先入库等）
        // 时，本轮范围里多出的未导入消息是盈余/串话残留，
        // 不是丢失，不报 reply-lost。
        const memberReplies = await db
          .select({
            replyToId: schema.messages.replyToId,
            memberId: schema.messages.memberId,
          })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.senderType, "member"),
              isNull(schema.messages.supersededAt),
            ),
          );
        const repliedKeys = new Set(
          memberReplies
            .filter((row) => row.replyToId !== null && row.memberId !== null)
            .map((row) => `${row.replyToId}:${row.memberId}`),
        );
        const channelsSummary: {
          id: number;
          slug: string;
          channelType: string;
          totalMessages: number;
          firstMessageId: number | null;
          lastMessageId: number | null;
          agentMessages: number;
          importedAgentMessages: number;
        }[] = [];
        for (const channel of page.items ?? []) {
          const items = await fetchHubChannelMessages(ctx, channel.id, 0, 30);
          const channelDispatches = allDispatches.filter(
            (row) => row.hubChannelId === channel.id,
          );
          const dispatchPromptIds = new Set(
            channelDispatches.map((row) => row.hubMessageId),
          );
          const dmMember =
            channel.channel_type === "dm" && channel.dm_agent_id !== null
              ? (() => {
                  const agent = agents.find(
                    (row) => row.id === channel.dm_agent_id,
                  );
                  return agent ? matchSeatForAgent(members, agent) : undefined;
                })()
              : undefined;
          let agentMessages = 0;
          let importedAgentMessages = 0;
          for (const item of items) {
            const snippet = item.content.replace(/\s+/g, " ").slice(0, 60);
            if (item.sender_type === "agent") {
              agentMessages += 1;
              const spaceRow = spaceBySourceKey.get(
                `hub:${channel.id}:${item.id}`,
              );
              if (spaceRow) {
                importedAgentMessages += 1;
                // 附件在 Hub 有、空间消息下没有：附件丢失。
                if (
                  hubAttachmentRefs(item).length > 0 &&
                  !messagesWithAttachments.has(spaceRow.id)
                ) {
                  addIssue({
                    kind: "attachment-missing",
                    channelId: channel.id,
                    hubMessageId: item.id,
                    dispatchId: null,
                    sessionId: spaceRow.sessionId,
                    detail: `Hub 消息带 ${hubAttachmentRefs(item).length} 个附件，空间消息 #${spaceRow.id} 下没有附件：${snippet}`,
                  });
                }
                continue;
              }
              if (isHubMachinePush(item.content)) continue;
              if (dmMember?.isHost && item.meta?.proactive_push) continue;
              if (
                item.content.trim().length === 0 &&
                hubAttachmentRefs(item).length === 0
              ) {
                continue;
              }
              // 这条属于哪条派发的本轮范围？
              const owner = channelDispatches
                .filter(
                  (row) =>
                    row.hubAgentId === item.sender_id &&
                    row.hubMessageId > 0 &&
                    row.hubMessageId < item.id,
                )
                .sort((a, b) => b.hubMessageId - a.hubMessageId)[0];
              const ownerBoundary = owner
                ? hubTurnBoundaryId({
                    items,
                    dispatch: owner,
                    channelDispatches,
                    generalChannelId,
                    includeFailure: true,
                  })
                : null;
              const inOwnerTurn =
                owner !== undefined &&
                (ownerBoundary === null || item.id < ownerBoundary) &&
                !item.meta?.proactive_push;
              if (
                inOwnerTurn &&
                owner &&
                repliedKeys.has(`${owner.userMessageId}:${owner.memberId}`) &&
                owner.hubReplyMessageId === null
              ) {
                // 问题已由其他路线回复，这条是盈余消息，不算丢失。
                continue;
              }
              if (inOwnerTurn && owner) {
                const pendingFollowUp =
                  owner.status === "done" && owner.followUpClosedAt === null;
                const awaitingReply =
                  owner.status === "pending" ||
                  owner.status === "processing" ||
                  hubDispatchLateEligible(owner);
                addIssue({
                  kind: pendingFollowUp
                    ? "follow-up-not-landed"
                    : awaitingReply
                      ? "reply-not-landed"
                      : "reply-lost",
                  channelId: channel.id,
                  hubMessageId: item.id,
                  dispatchId: owner.id,
                  sessionId: owner.sessionId,
                  detail: `${pendingFollowUp ? "派发已回复但跟随未关门，这条本轮消息还没补入" : awaitingReply ? "派发在等/可补拉，这条回复还没落地" : "派发已终态关门，这条本轮消息没进空间（真丢失）"}：${snippet}`,
                });
              } else if (channel.channel_type === "dm") {
                addIssue({
                  kind: "dm-message-not-imported",
                  channelId: channel.id,
                  hubMessageId: item.id,
                  dispatchId: null,
                  sessionId: null,
                  detail: `单聊成员消息没进 1v1（主动推送或无绑定回复）：${snippet}`,
                });
              } else {
                addIssue({
                  kind: "general-unbound-agent-message",
                  channelId: channel.id,
                  hubMessageId: item.id,
                  dispatchId: null,
                  sessionId: null,
                  detail: `群聊成员发言不属于任何空间派发本轮范围（按设计不导入，确认不是串话遗漏）：${snippet}`,
                });
              }
            } else if (item.sender_type === "human") {
              if (channel.channel_type !== "dm") continue;
              if (dispatchPromptIds.has(item.id)) continue;
              if (item.content.includes("RT-DISPATCH-")) continue;
              if (inboundKeys.has(`hub-inbound:${channel.id}:${item.id}`)) {
                continue;
              }
              if (
                item.content.trim().length === 0 &&
                hubAttachmentRefs(item).length === 0
              ) {
                continue;
              }
              addIssue({
                kind: "dm-question-not-imported",
                channelId: channel.id,
                hubMessageId: item.id,
                dispatchId: null,
                sessionId: null,
                detail: `Hub 单聊提问没导入空间：${snippet}`,
              });
            } else if (item.sender_type === "system") {
              const retryId = hubMetaNumber(item, "retry_message_id");
              if (retryId === null) continue;
              const dispatch = channelDispatches.find(
                (row) => row.hubMessageId === retryId,
              );
              if (!dispatch) {
                addIssue({
                  kind: "failure-without-dispatch",
                  channelId: channel.id,
                  hubMessageId: item.id,
                  dispatchId: null,
                  sessionId: null,
                  detail: `Hub 生成失败指向派发消息 ${retryId}，空间没有这条派发行（可能是沙箱测试派发）：${snippet}`,
                });
              } else if (
                dispatch.status === "pending" ||
                dispatch.status === "processing"
              ) {
                addIssue({
                  kind: "failure-not-settled",
                  channelId: channel.id,
                  hubMessageId: item.id,
                  dispatchId: dispatch.id,
                  sessionId: dispatch.sessionId,
                  detail: `Hub 已生成失败但派发仍是 ${dispatch.status}，没结算：${snippet}`,
                });
              }
            }
          }
          channelsSummary.push({
            id: channel.id,
            slug: channel.slug ?? "",
            channelType: channel.channel_type ?? "",
            totalMessages: items.length,
            firstMessageId: items[0]?.id ?? null,
            lastMessageId: items[items.length - 1]?.id ?? null,
            agentMessages,
            importedAgentMessages,
          });
          // 派发侧：卡住/残留/串话嫌疑。
          for (const dispatch of channelDispatches) {
            const ageMs = Date.now() - dispatch.createdAt.getTime();
            if (dispatch.hubMessageId === 0 && ageMs > 10 * 60_000) {
              addIssue({
                kind: "dispatch-claim-orphan",
                channelId: channel.id,
                hubMessageId: null,
                dispatchId: dispatch.id,
                sessionId: dispatch.sessionId,
                detail: `派发占位行超过 10 分钟没发进 Hub（status=${dispatch.status}），发送可能中断`,
              });
            }
            if (
              dispatch.status === "pending" &&
              dispatch.hubMessageId > 0 &&
              ageMs > 15 * 60_000
            ) {
              addIssue({
                kind: "dispatch-pending-stale",
                channelId: channel.id,
                hubMessageId: dispatch.hubMessageId,
                dispatchId: dispatch.id,
                sessionId: dispatch.sessionId,
                detail: `派发 pending 超过 15 分钟没结算（超时判定没跑或被挡）`,
              });
            }
            if (
              dispatch.status === "processing" &&
              dispatch.hubMessageId > 0 &&
              Date.now() - dispatch.updatedAt.getTime() > 3 * 60_000
            ) {
              addIssue({
                kind: "dispatch-processing-stale",
                channelId: channel.id,
                hubMessageId: dispatch.hubMessageId,
                dispatchId: dispatch.id,
                sessionId: dispatch.sessionId,
                detail: `派发认领 processing 超过 3 分钟没完成（同步中断，下次同步应重认领）`,
              });
            }
            if (
              dispatch.hubReplyMessageId !== null &&
              !spaceBySourceKey.has(
                `hub:${channel.id}:${dispatch.hubReplyMessageId}`,
              )
            ) {
              // 回复可能由总管中转入库（无 hub source_key）：查
              // 该问题下有没有这位成员的回复，有则不算丢失。
              const [relayReply] = await db
                .select({ id: schema.messages.id })
                .from(schema.messages)
                .where(
                  and(
                    eq(schema.messages.replyToId, dispatch.userMessageId),
                    eq(schema.messages.senderType, "member"),
                    eq(schema.messages.memberId, dispatch.memberId),
                    isNull(schema.messages.supersededAt),
                  ),
                )
                .limit(1);
              if (!relayReply) {
                addIssue({
                  kind: "bound-reply-not-in-space",
                  channelId: channel.id,
                  hubMessageId: dispatch.hubReplyMessageId,
                  dispatchId: dispatch.id,
                  sessionId: dispatch.sessionId,
                  detail: `派发已绑定 Hub 回复但空间里没有这条回复（认领后入库中断）`,
                });
              }
            }
            if (dispatch.hubReplyMessageId !== null) {
              const spaceRow = spaceBySourceKey.get(
                `hub:${channel.id}:${dispatch.hubReplyMessageId}`,
              );
              if (
                spaceRow &&
                (spaceRow.sessionId !== dispatch.sessionId ||
                  (spaceRow.replyToId !== null &&
                    spaceRow.replyToId !== dispatch.userMessageId))
              ) {
                addIssue({
                  kind: "reply-binding-mismatch",
                  channelId: channel.id,
                  hubMessageId: dispatch.hubReplyMessageId,
                  dispatchId: dispatch.id,
                  sessionId: dispatch.sessionId,
                  detail: `绑定的回复落在会话 ${spaceRow.sessionId}/问题 ${spaceRow.replyToId}，派发期望会话 ${dispatch.sessionId}/问题 ${dispatch.userMessageId}（串话嫌疑）`,
                });
              }
            }
          }
        }
        const issueCounts: Record<string, number> = {};
        for (const issue of issues) {
          issueCounts[issue.kind] = (issueCounts[issue.kind] ?? 0) + 1;
        }
        return {
          configured: true,
          checkedAt,
          channels: channelsSummary,
          issues,
          issueCounts,
          error: null,
        };
      } catch (error) {
        return {
          configured: true,
          checkedAt,
          channels: [],
          issues: [],
          issueCounts: {},
          error: await noteHubError(ctx, error),
        };
      }
    },
  }),

  getMemberSoul: defineAction({
    description:
      "读取一位 Muse 成员当前在 Hub 里的 SOUL.md 全文（直连已配置时），供灵魂编辑器打开时显示真实内容；未配置或读不到时返回 source=local 与空间里保存的文本。",
    privileged: [privileged.hubHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({ memberId: z.number().int().positive() }),
    response: z.object({
      soulText: z.string(),
      source: z.enum(["hub", "local"]),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const members = await loadMembers(ctx);
      const member = members.find((row) => row.id === args.memberId);
      if (!member) throw new Error("找不到这位成员");
      const config = await loadHubConfig(ctx);
      if (!isClaudeSeat(member) || !hubConfigured(config)) {
        return { soulText: member.soulText, source: "local" as const, error: null };
      }
      try {
        const agents = await listHubAgents(ctx);
        const agent = hubAgentForMember(agents, member);
        if (!agent) {
          return {
            soulText: member.soulText,
            source: "local" as const,
            error: `Hub 里没找到 ${seatLabel(member)} 对应的成员`,
          };
        }
        const result = await hubCall<{ files: Record<string, string> }>(
          ctx,
          `/api/agents/${agent.id}/workspace-files`,
          {},
          "读取 Hub 灵魂文件",
        );
        return {
          soulText: result.files?.["SOUL.md"] ?? "",
          source: "hub" as const,
          error: null,
        };
      } catch (error) {
        return {
          soulText: member.soulText,
          source: "local" as const,
          error: await noteHubError(ctx, error),
        };
      }
    },
  }),

  saveIdentityDoc: defineAction({
    description:
      "保存一位成员的身份文档（Markdown，存 DB，指挥台编辑）：外部座位下次派发起每次完整注入 system 固定前缀；Muse 成员在每个会话下次派发时补发完整版、之后增量不重复。保存内容与自动生成默认版一致时按默认版记（随名/角色/名单自动刷新），否则记为自定义、不再被自动覆盖。生图座位文档只保存不注入（保持生图 prompt 干净）。",
    request: z.object({
      memberId: z.number().int().positive(),
      identityDoc: z.string().trim().min(1).max(6000),
    }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = members.find((row) => row.id === args.memberId);
      if (!member || member.kind !== "ai") throw new Error("找不到这位成员");
      const isDefault = args.identityDoc === defaultIdentityDoc(member, members);
      const [updated] = await db
        .update(schema.members)
        .set({
          identityDoc: args.identityDoc,
          identityDocIsDefault: isDefault,
          identityDocUpdatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("身份文档没能保存，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),

  restoreIdentityDoc: defineAction({
    description:
      "把一位成员的身份文档恢复为自动生成默认版（按当前名称/角色/账号/座位类型/成员名单生成，含圆桌规矩与输出规范），之后随名/角色/名单变化自动刷新；Muse 成员在每个会话下次派发时补发完整版。",
    request: z.object({ memberId: z.number().int().positive() }),
    response: z.object({ member: memberSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const member = members.find((row) => row.id === args.memberId);
      if (!member || member.kind !== "ai") throw new Error("找不到这位成员");
      const [updated] = await db
        .update(schema.members)
        .set({
          identityDoc: defaultIdentityDoc(member, members),
          identityDocIsDefault: true,
          identityDocUpdatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.members.id, member.id))
        .returning();
      if (!updated) throw new Error("身份文档没能恢复，请再试一次");
      ctx.invalidateQueries();
      return { member: toMember(updated) };
    },
  }),

  saveDraft: defineAction({
    description:
      "保存一个会话的输入草稿与回复者选择（按会话持久化，切换会话或刷新不丢；发送成功后草稿自动清空）。",
    request: z.object({
      sessionId: z.number().int().positive(),
      draftText: z.string().max(4000),
      targetMemberIds: z.array(z.number().int().positive()).max(20).default([]),
      draftRevision: z.number().int().min(0).default(0),
    }),
    response: z.object({ ok: z.literal(true), draftRevision: z.number(), accepted: z.boolean() }),
    async handler(ctx, args) {
      const session = await loadSession(ctx, args.sessionId);
      const current = session.draftRevision ?? 0;
      if (args.draftRevision > 0 && args.draftRevision < current) {
        return { ok: true as const, draftRevision: current, accepted: false };
      }
      const next = Math.max(current + 1, args.draftRevision);
      const updated = await ctx.db<typeof schema>().update(schema.sessions).set({
        draftText: args.draftText, draftTargetIds: JSON.stringify(args.targetMemberIds), draftRevision: next,
      }).where(and(eq(schema.sessions.id, args.sessionId), eq(schema.sessions.draftRevision, current))).returning({ id: schema.sessions.id });
      if (updated.length === 0) {
        const fresh = await loadSession(ctx, args.sessionId);
        return { ok: true as const, draftRevision: fresh.draftRevision ?? 0, accepted: false };
      }
      return { ok: true as const, draftRevision: next, accepted: true };
    },
  }),

  setSessionFlags: defineAction({
    description:
"设置会话治理标记（只改传了的字段）：pinned 置顶、archived 归档/取消归档、debateEnabled 第二轮互评开关（默认关）、toolsEnabled 联网/工具开关（默认关、按会话记住；开启后外部文本座位自主调用只读工具（联网搜索/读网页/当前时间/查会话历史/计算器/天气/汇率/翻译/单位换算/日期计算），上限 6 步，轨迹在回复里可折叠查看）、templateName 讨论模板名。",
    request: z.object({
      sessionId: z.number().int().positive(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      debateEnabled: z.boolean().optional(),
      toolsEnabled: z.boolean().optional(),
      templateName: z.string().max(40).optional(),
      costBudgetTokens: z.number().int().min(0).nullable().optional(),
      planModeEnabled: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await loadSession(ctx, args.sessionId);
      await ctx
        .db<typeof schema>()
        .update(schema.sessions)
        .set({
          ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
          ...(args.archived !== undefined
            ? { archivedAt: args.archived ? new Date() : null }
            : {}),
          ...(args.debateEnabled !== undefined
            ? { debateEnabled: args.debateEnabled }
            : {}),
          ...(args.toolsEnabled !== undefined
            ? { toolsEnabled: args.toolsEnabled }
            : {}),
          ...(args.templateName !== undefined
            ? { templateName: args.templateName }
            : {}),
          ...(args.costBudgetTokens !== undefined ? { costBudgetTokens: args.costBudgetTokens } : {}),
          ...(args.planModeEnabled !== undefined ? { planModeEnabled: args.planModeEnabled } : {}),
        })
        .where(eq(schema.sessions.id, args.sessionId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  searchMessages: defineAction({
    description:
      "跨会话全文搜索消息正文（Cmd+K 命令面板用，FTS5 trigram 全文索引覆盖全部历史，不再只扫最近 3000 条；1–2 字短查询走 LIKE 全表匹配）：返回命中的会话、发送者与摘录，点开跳回对应会话。",
    request: z.object({
      query: z.string().trim().min(1).max(100),
      limit: z.number().int().min(1).max(50).default(30),
    }),
    response: z.object({
      results: z.array(
        z.object({
          messageId: z.number(),
          sessionId: z.number(),
          sessionTitle: z.string(),
          senderName: z.string(),
          excerpt: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const needle = args.query.toLowerCase();
      // 全文索引：trigram 需要至少 3 个字符；短查询用 LIKE 全表
      // 匹配（仍覆盖全部历史）。FTS 表不存在（旧库未迁移）时回退
      // LIKE，不让搜索整体失效。
      type SearchRow = {
        id: number;
        session_id: number | null;
        sender_type: string;
        sender_name: string;
        content: string;
        created_at: number;
      };
      let rawRows: SearchRow[] = [];
      const likePattern = `%${args.query.replace(/[%_\\]/g, "\\$&")}%`;
      const likeQuery = () =>
        db.all<SearchRow>(sql`
          SELECT id, session_id, sender_type, sender_name, content, created_at
          FROM messages
          WHERE superseded_at IS NULL
            AND sender_type != 'system'
            AND session_id IS NOT NULL
            AND (content LIKE ${likePattern} ESCAPE '\\' OR sender_name LIKE ${likePattern} ESCAPE '\\')
          ORDER BY id DESC
          LIMIT ${args.limit * 2}
        `);
      if ([...args.query].length >= 3) {
        try {
          rawRows = await db.all<SearchRow>(sql`
            SELECT m.id, m.session_id, m.sender_type, m.sender_name, m.content, m.created_at
            FROM messages_fts
            JOIN messages m ON m.id = messages_fts.rowid
            WHERE messages_fts MATCH ${`"${args.query.replace(/"/g, '""')}"`}
              AND m.superseded_at IS NULL
              AND m.sender_type != 'system'
              AND m.session_id IS NOT NULL
            ORDER BY bm25(messages_fts), m.id DESC
            LIMIT ${args.limit * 2}
          `);
        } catch {
          rawRows = await likeQuery();
        }
      } else {
        rawRows = await likeQuery();
      }
      const rows = rawRows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        senderType: row.sender_type,
        senderName: row.sender_name,
        content: row.content,
        createdAt: new Date(row.created_at),
      }));
      const sessionRows = await db.select().from(schema.sessions);
      const titleById = new Map(sessionRows.map((row) => [row.id, row.title]));
      const results = [];
      for (const row of rows) {
        if (row.sessionId === null || row.senderType === "system") continue;
        let index = row.content.toLowerCase().indexOf(needle);
        if (index < 0) {
          if (!row.senderName.toLowerCase().includes(needle)) continue;
          index = 0;
        }
        const start = Math.max(0, index - 40);
        results.push({
          messageId: row.id,
          sessionId: row.sessionId,
          sessionTitle: titleById.get(row.sessionId) ?? "会话",
          senderName: row.senderName,
          excerpt: `${start > 0 ? "…" : ""}${row.content
            .slice(start, index + args.query.length + 60)
            .replace(/\s+/g, " ")}…`,
          createdAt: row.createdAt.toISOString(),
        });
        if (results.length >= args.limit) break;
      }
      return { results };
    },
  }),

  getMessageContext: defineAction({
    description: "按消息 id 返回该消息前后片段（搜索直达原文用），不加载整会话历史。",
    request: z.object({ messageId: z.number().int().positive(), before: z.number().int().min(0).max(80).default(40), after: z.number().int().min(0).max(80).default(40) }),
    response: z.object({ sessionId: z.number(), messages: z.array(messageSchema), hasMoreBefore: z.boolean(), hasMoreAfter: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [target] = await db.select().from(schema.messages).where(eq(schema.messages.id, args.messageId)).limit(1);
      if (!target || target.sessionId === null) throw new Error("找不到这条消息");
      const beforeRows = await db.select().from(schema.messages).where(and(eq(schema.messages.sessionId, target.sessionId), lt(schema.messages.id, target.id), isNull(schema.messages.supersededAt))).orderBy(desc(schema.messages.id)).limit(args.before + 1);
      const afterRows = await db.select().from(schema.messages).where(and(eq(schema.messages.sessionId, target.sessionId), gt(schema.messages.id, target.id), isNull(schema.messages.supersededAt))).orderBy(asc(schema.messages.id)).limit(args.after + 1);
      const rows = [...beforeRows.slice(0, args.before).reverse(), target, ...afterRows.slice(0, args.after)];
      const attachmentsByMessage = await loadAttachmentsByMessage(ctx, rows.map((r) => r.id), false);
      return { sessionId: target.sessionId, messages: rows.map((row) => ({ ...toMessage(row), attachments: attachmentsByMessage.get(row.id) ?? [] })), hasMoreBefore: beforeRows.length > args.before, hasMoreAfter: afterRows.length > args.after };
    },
  }),

  exportSession: defineAction({
    description:
      "导出一个会话为 Markdown 或 JSON（消息、模型标注、真实用量、路线、附件清单；不含任何 Key）。",
    request: z.object({
      sessionId: z.number().int().positive(),
      format: z.enum(["markdown", "json"]).default("markdown"),
    }),
    response: z.object({
      filename: z.string(),
      content: z.string(),
      mimeType: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const rows = await db
        .select()
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.sessionId, session.id),
            isNull(schema.messages.supersededAt),
          ),
        )
        .orderBy(asc(schema.messages.id));
      const attachmentsByMessage = await loadAttachmentsByMessage(
        ctx,
        rows.map((row) => row.id),
        false,
      );
      const safeTitle =
        session.title.replace(/[^\w\-()一-鿿]+/g, "_").slice(0, 40) ||
        "圆桌会话";
      if (args.format === "json") {
        return {
          filename: `${safeTitle}.json`,
          mimeType: "application/json",
          content: JSON.stringify(
            {
              title: session.title,
              exportedAt: new Date().toISOString(),
              pinnedContext: session.pinnedContext,
              contextSummary: session.contextSummary,
              messages: rows.map((row) => ({
                id: row.id,
                senderType: row.senderType,
                senderName: row.senderName,
                senderModel: row.senderModel,
                content: row.content,
                roundKind: row.roundKind,
                route: row.route,
                usage: {
                  inputTokens: row.usageInputTokens,
                  outputTokens: row.usageOutputTokens,
                  totalTokens: row.usageTotalTokens,
                },
                durationMs: row.durationMs,
                picked: row.pickedAt !== null,
                memberId: row.memberId,
                targetMemberIds: parseTargetIds(row.targetMemberIds),
                targetModels: parseTargetModels(row.targetModels),
                replyToId: row.replyToId,
                quote:
                  row.quoteMessageId !== null
                    ? {
                        messageId: row.quoteMessageId,
                        senderName: row.quoteSenderName,
                        excerpt: row.quoteExcerpt,
                      }
                    : null,
                editHistory: parseEditHistory(row.editHistory),
                reasoningText: row.reasoningText,
                toolTrace: row.toolTrace,
                skillName: row.skillName,
                supersededAt: row.supersededAt?.toISOString() ?? null,
                attachments: (attachmentsByMessage.get(row.id) ?? []).map(
                  (attachment) => ({
                    filename: attachment.filename,
                    mimeType: attachment.mimeType,
                    sizeBytes: attachment.sizeBytes,
                  }),
                ),
                createdAt: row.createdAt.toISOString(),
              })),
            },
            null,
            2,
          ),
        };
      }
      const lines: string[] = [
        `# ${session.title}`,
        "",
        `导出于 ${new Date().toLocaleString("zh-CN")}`,
        "",
      ];
      if (session.pinnedContext.trim()) {
        lines.push("## 置顶背景", "", session.pinnedContext.trim(), "");
      }
      if (session.contextSummary.trim()) {
        lines.push("## 上下文摘要", "", session.contextSummary.trim(), "");
      }
      for (const row of rows) {
        const when = row.createdAt.toLocaleString("zh-CN");
        const meta = [
          row.senderModel,
          row.route,
          row.usageTotalTokens !== null
            ? `${row.usageTotalTokens} tokens`
            : "",
          row.durationMs !== null
            ? `${(row.durationMs / 1000).toFixed(1)}s`
            : "",
          row.pickedAt !== null ? "已选优" : "",
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(
          `## ${row.senderName}${meta ? `（${meta}）` : ""}`,
          "",
          `_${when}_`,
          "",
        );
        for (const quote of quotesOfRow(row)) {
          if (!quote.excerpt) continue;
          lines.push(
            `> 引用 ${quote.senderName}（#${quote.messageId}）：${quote.excerpt}`,
            "",
          );
        }
        lines.push(row.content || "（无文字内容）", "");
        if (row.reasoningText.trim()) {
          lines.push(
            "<details><summary>思考过程</summary>",
            "",
            row.reasoningText.trim(),
            "",
            "</details>",
            "",
          );
        }
        const toolTrace = parseToolTrace(row.toolTrace);
        if (toolTrace.length > 0) {
          lines.push(
            "<details><summary>工具轨迹</summary>",
            "",
            ...toolTrace.map(
              (entry) =>
                `- ${entry.tool}${entry.argsSummary ? `（${entry.argsSummary}）` : ""}${entry.resultSummary ? `：${entry.resultSummary}` : ""}`,
            ),
            "",
            "</details>",
            "",
          );
        }
        const editHistory = parseEditHistory(row.editHistory);
        if (editHistory.length > 0) {
          lines.push(
            "<details><summary>编辑历史</summary>",
            "",
            ...editHistory.map(
              (entry, index) => `${index + 1}. ${entry.content}`,
            ),
            "",
            "</details>",
            "",
          );
        }
        for (const attachment of attachmentsByMessage.get(row.id) ?? []) {
          lines.push(`- 附件：${attachment.filename}（${attachment.mimeType}）`);
        }
        if ((attachmentsByMessage.get(row.id) ?? []).length > 0) lines.push("");
      }
      return {
        filename: `${safeTitle}.md`,
        mimeType: "text/markdown",
        content: lines.join("\n"),
      };
    },
  }),

  listGallery: defineAction({
    description:
      "生成图画廊：跨会话列出成员回复里的图片（生图座位生成与 Hub 回复图片），带会话、成员与模型标注，可一键作参考图。",
    request: z.object({
      limit: z.number().int().min(1).max(200).default(120),
    }),
    response: z.object({
      items: z.array(
        z.object({
          attachmentId: z.number(),
          filename: z.string(),
          url: z.string(),
          sizeBytes: z.number(),
          origin: z.string(),
          sessionId: z.number(),
          sessionTitle: z.string(),
          messageId: z.number(),
          memberId: z.number().nullable(),
          senderName: z.string(),
          senderModel: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const rows: (typeof schema.attachments.$inferSelect)[] = [];
      for (let page = 0; page < 5; page += 1) {
        const batch = await db
          .select()
          .from(schema.attachments)
          .where(
            page === 0
              ? eq(schema.attachments.kind, "image")
              : and(
                  eq(schema.attachments.kind, "image"),
                  lt(schema.attachments.id, rows[rows.length - 1]?.id ?? 0),
                ),
          )
          .orderBy(desc(schema.attachments.id))
          .limit(400);
        rows.push(...batch);
        if (batch.length < 400) break;
        const memberImages = rows.filter((row) => row.messageId !== null);
        if (memberImages.length >= args.limit * 2) break;
      }
      const messageIds = [
        ...new Set(
          rows
            .map((row) => row.messageId)
            .filter((id): id is number => id !== null),
        ),
      ];
      const messageRows =
        messageIds.length > 0
          ? await db
              .select()
              .from(schema.messages)
              .where(inArray(schema.messages.id, messageIds))
          : [];
      const messageById = new Map(messageRows.map((row) => [row.id, row]));
      const sessionRows = await db.select().from(schema.sessions);
      const titleById = new Map(sessionRows.map((row) => [row.id, row.title]));
      const items = [];
      for (const row of rows) {
        if (row.messageId === null) continue;
        const message = messageById.get(row.messageId);
        if (!message || message.senderType !== "member") continue;
        if (message.sessionId === null || message.supersededAt !== null) {
          continue;
        }
        const attachment = await toAttachment(ctx, row, false);
        items.push({
          attachmentId: row.id,
          filename: row.filename,
          url: attachment.url,
          sizeBytes: row.sizeBytes,
          origin: row.origin || "generated",
          sessionId: message.sessionId,
          sessionTitle: titleById.get(message.sessionId) ?? "会话",
          messageId: message.id,
          memberId: message.memberId,
          senderName: message.senderName,
          senderModel: message.senderModel,
          createdAt: row.createdAt.toISOString(),
        });
        if (items.length >= args.limit) break;
      }
      return { items };
    },
  }),

  cloneAttachment: defineAction({
    description:
      "把一张已有图片附件克隆为当前会话输入框的待发送参考图（共享同一份图片字节，不重复占用存储；发送时随消息绑定）。",
    request: z.object({
      attachmentId: z.number().int().positive(),
      sessionId: z.number().int().positive(),
    }),
    response: z.object({ attachment: attachmentSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadSession(ctx, args.sessionId);
      const [source] = await db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.id, args.attachmentId))
        .limit(1);
      if (!source) throw new Error("找不到这张图片，可能已被删除");
      if (source.kind !== "image") {
        throw new Error("只有图片能作参考图");
      }
      const [created] = await db
        .insert(schema.attachments)
        .values({
          messageId: null,
          sessionId: args.sessionId,
          blobKey: source.blobKey,
          filename: source.filename,
          mimeType: source.mimeType,
          sizeBytes: source.sizeBytes,
          kind: source.kind,
          textContent: source.textContent,
          origin: "reference",
        })
        .returning();
      if (!created) throw new Error("参考图没能添加，请再试一次");
      return { attachment: await toAttachment(ctx, created, false) };
    },
  }),

  redeliverHubImageFiles: defineAction({
    description:
      "把会话里已有的图片附件原图文件端到端补发给一位 Muse（Hub）成员：克隆附件随一条补发消息正常派发，原图附到成员所在 Hub 频道、派发带 hubctl fetch 命令+sha256，成员凭自己的 scoped 凭证经 Hub agent-bridge 下载落 workspace/your_files/ 校验后回报。全程只经空间/Hub/成员工作区，禁止任何第三方文件托管或无密码分享链接。requestKey 传了则幂等（同 key 不重复补发、不重复烧成员额度）。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      sessionId: z.number().int().positive(),
      memberId: z.number().int().positive(),
      attachmentIds: z.array(z.number().int().positive()).min(1).max(6),
      requestKey: z.string().trim().max(120).default(""),
    }),
    response: z.object({
      messageId: z.number(),
      sessionId: z.number(),
      targetMemberIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadSession(ctx, args.sessionId);
      const members = await loadMembers(ctx);
      const member = members.find((row) => row.id === args.memberId);
      if (!member || !isClaudeSeat(member)) {
        throw new Error("补发对象必须是 Muse（Hub）成员");
      }
      if (args.requestKey) {
        const [existing] = await db
          .select()
          .from(schema.messages)
          .where(
            eq(
              schema.messages.sourceKey,
              `client:${args.sessionId}:${args.requestKey}`,
            ),
          )
          .limit(1);
        if (existing) {
          return {
            messageId: existing.id,
            sessionId: existing.sessionId ?? args.sessionId,
            targetMemberIds: parseTargetIds(existing.targetMemberIds),
          };
        }
      }
      const sources = await db
        .select()
        .from(schema.attachments)
        .where(inArray(schema.attachments.id, args.attachmentIds))
        .orderBy(asc(schema.attachments.id));
      if (
        sources.length !== args.attachmentIds.length ||
        sources.some((row) => row.kind !== "image")
      ) {
        throw new Error("有附件没找到或不是图片，补发已取消");
      }
      const cloneIds: number[] = [];
      for (const source of sources) {
        const [created] = await db
          .insert(schema.attachments)
          .values({
            messageId: null,
            sessionId: args.sessionId,
            blobKey: source.blobKey,
            filename: source.filename,
            mimeType: source.mimeType,
            sizeBytes: source.sizeBytes,
            kind: source.kind,
            textContent: source.textContent,
            origin: "reference",
          })
          .returning({ id: schema.attachments.id });
        if (!created) throw new Error("补发附件克隆失败，请再试一次");
        cloneIds.push(created.id);
      }
      const result = await performSend(ctx, {
        sessionId: args.sessionId,
        content: `【原图文件补发 · 端到端】@${member.name} 这 ${sources.length} 张原图文件本体补发给你：原图已随本条派发附到你所在的 Hub 频道，请先按派发末尾「图片文件交付」的 hubctl fetch 命令把每张原图下载到 workspace/your_files/ 并校验 sha256 与派发里一致，然后回报每张的 sha256 确认拿到原图文件，再继续之前需要原图的任务（如有）。下载或校验失败明确报告卡点；禁止把文件上传到任何第三方文件托管或生成无密码分享链接。`,
        targetMemberIds: [member.id],
        attachmentIds: cloneIds,
        quoteMessageId: null,
        quoteExcerpt: "",
        roundKind: "",
        chainMode: "parallel",
        clientRequestKey: args.requestKey || undefined,
      });
      return {
        messageId: result.messageId,
        sessionId: result.sessionId,
        targetMemberIds: result.targetMemberIds,
      };
    },
  }),

  markPicked: defineAction({
    description:
      "选优标记：把一条成员回复标为本轮最佳（picked=true）或取消标记；同一问题下其他回复的标记会被清除。",
    request: z.object({
      messageId: z.number().int().positive(),
      picked: z.boolean().default(true),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [message] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!message || message.senderType !== "member") {
        throw new Error("只能给成员回复做选优标记");
      }
      if (args.picked && message.replyToId !== null) {
        await db
          .update(schema.messages)
          .set({ pickedAt: null })
          .where(eq(schema.messages.replyToId, message.replyToId));
      }
      await db
        .update(schema.messages)
        .set({ pickedAt: args.picked ? new Date() : null })
        .where(eq(schema.messages.id, message.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getDbHealth: defineAction({
    description:
      "数据库健康只读报告：各表行数、孤儿附件/生图账本、附件引用字节量、FTS5 全文索引状态。只读，不删任何数据。",
    request: z.object({}),
    response: z.object({
      tables: z.array(z.object({ name: z.string(), rows: z.number() })),
      orphanDraftAttachments: z.number(),
      supersededAttachments: z.number(),
      orphanClaims: z.number(),
      attachmentBytes: z.number(),
      ftsRows: z.number().nullable(),
      ftsMissing: z.number().nullable(),
      ftsExtra: z.number().nullable(),
      blobGcPending: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      // 健康检查真正只读：不 ensureSeed、不写任何行。
      const count = async (query: ReturnType<typeof sql>) => {
        const [row] = await db.all<{ n: number }>(query);
        return row?.n ?? 0;
      };
      const tableQueries: [string, ReturnType<typeof sql>][] = [
        ["members", sql`SELECT COUNT(*) AS n FROM members`],
        ["sessions", sql`SELECT COUNT(*) AS n FROM sessions`],
        ["messages", sql`SELECT COUNT(*) AS n FROM messages`],
        ["attachments", sql`SELECT COUNT(*) AS n FROM attachments`],
        ["hub_dispatches", sql`SELECT COUNT(*) AS n FROM hub_dispatches`],
        ["direct_dispatches", sql`SELECT COUNT(*) AS n FROM direct_dispatches`],
        ["queued_sends", sql`SELECT COUNT(*) AS n FROM queued_sends`],
        ["chain_runs", sql`SELECT COUNT(*) AS n FROM chain_runs`],
        ["chain_steps", sql`SELECT COUNT(*) AS n FROM chain_steps`],
        ["discussion_runs", sql`SELECT COUNT(*) AS n FROM discussion_runs`],
        ["discussion_turns", sql`SELECT COUNT(*) AS n FROM discussion_turns`],
        ["summary_versions", sql`SELECT COUNT(*) AS n FROM summary_versions`],
        ["context_dispatch_snapshots", sql`SELECT COUNT(*) AS n FROM context_dispatch_snapshots`],
        ["member_session_context", sql`SELECT COUNT(*) AS n FROM member_session_context`],
        ["image_generation_claims", sql`SELECT COUNT(*) AS n FROM image_generation_claims`],
        ["image_regen_jobs", sql`SELECT COUNT(*) AS n FROM image_regen_jobs`],
        ["approvals", sql`SELECT COUNT(*) AS n FROM approvals`],
        ["tasks", sql`SELECT COUNT(*) AS n FROM tasks`],
        ["app_meta", sql`SELECT COUNT(*) AS n FROM app_meta`],
        ["message_executions", sql`SELECT COUNT(*) AS n FROM message_executions`],
        ["plan_runs", sql`SELECT COUNT(*) AS n FROM plan_runs`],
        ["plan_steps", sql`SELECT COUNT(*) AS n FROM plan_steps`],
        ["checkpoints", sql`SELECT COUNT(*) AS n FROM checkpoints`],
        ["blob_gc_queue", sql`SELECT COUNT(*) AS n FROM blob_gc_queue`],
        ["approval_decision_events", sql`SELECT COUNT(*) AS n FROM approval_decision_events`],
      ];
      const tables = [];
      for (const [name, query] of tableQueries) {
        tables.push({ name, rows: await count(query) });
      }
      let ftsRows: number | null = null;
      try {
        ftsRows = await count(sql`SELECT COUNT(*) AS n FROM messages_fts`);
      } catch {
        ftsRows = null;
      }
      const [bytesRow] = await db.all<{ n: number }>(
        sql`SELECT COALESCE(SUM(size_bytes),0) AS n FROM attachments`,
      );
      return {
        tables,
        orphanDraftAttachments: await count(
          sql`SELECT COUNT(*) AS n FROM attachments WHERE message_id IS NULL AND origin != 'superseded'`,
        ),
        supersededAttachments: await count(
          sql`SELECT COUNT(*) AS n FROM attachments WHERE origin = 'superseded'`,
        ),
        orphanClaims: await count(
          sql`SELECT COUNT(*) AS n FROM image_generation_claims c LEFT JOIN messages m ON m.id = c.anchor_message_id WHERE m.id IS NULL`,
        ),
        attachmentBytes: bytesRow?.n ?? 0,
        ftsRows,
        ftsMissing: ftsRows === null ? null : await count(sql`SELECT COUNT(*) AS n FROM messages m LEFT JOIN messages_fts f ON f.rowid = m.id WHERE f.rowid IS NULL`),
        ftsExtra: ftsRows === null ? null : await count(sql`SELECT COUNT(*) AS n FROM messages_fts f LEFT JOIN messages m ON m.id = f.rowid WHERE m.id IS NULL`),
        blobGcPending: await count(sql`SELECT COUNT(*) AS n FROM blob_gc_queue WHERE status IN ('pending','failed')`),
      };
    },
  }),

  runDbMaintenance: defineAction({
    description:
      "数据库维护清理：删除超过保留天数的终态运营行（排队/派发/链/讨论/生图任务/上下文快照）、每会话只留最近 10 个摘要版本、清理超期废稿与被替换旧图附件及其无引用 blob，可选重建 FTS5。dryRun=true 只报告将删数量不真删；消息与会话本身永不删。",
    request: z.object({
      retentionDays: z.number().int().min(7).max(3650).default(90),
      dryRun: z.boolean().default(true),
      rebuildFts: z.boolean().default(false),
    }),
    response: z.object({
      dryRun: z.boolean(),
      deleted: z.array(z.object({ name: z.string(), rows: z.number() })),
      ftsRebuilt: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cutoff = new Date(Date.now() - args.retentionDays * 86_400_000);
      const deleted: { name: string; rows: number }[] = [];
      const prune = async (
        name: string,
        countRows: () => Promise<number>,
        deleteRows: () => Promise<number>,
      ) => {
        const rows = args.dryRun ? await countRows() : await deleteRows();
        deleted.push({ name, rows });
      };
      const countWhere = async (
        table:
          | typeof schema.queuedSends
          | typeof schema.directDispatches
          | typeof schema.hubDispatches
          | typeof schema.imageRegenJobs,
        statuses: string[],
      ) => {
        const rows = await db
          .select({ id: table.id })
          .from(table)
          .where(
            and(
              inArray(table.status, statuses as never[]),
              lt(table.updatedAt, cutoff),
            ),
          );
        return rows.length;
      };
      const countSnapshots = async () =>
        (
          await db
            .select({ id: schema.contextDispatchSnapshots.id })
            .from(schema.contextDispatchSnapshots)
            .where(lt(schema.contextDispatchSnapshots.createdAt, cutoff))
        ).length;
      await prune(
        "queued_sends",
        () => countWhere(schema.queuedSends, ["sent", "cancelled", "failed"]),
        async () =>
          (
            await db
              .delete(schema.queuedSends)
              .where(
                and(
                  inArray(schema.queuedSends.status, ["sent", "cancelled", "failed"]),
                  lt(schema.queuedSends.updatedAt, cutoff),
                ),
              )
              .returning({ id: schema.queuedSends.id })
          ).length,
      );
      await prune(
        "direct_dispatches",
        () => countWhere(schema.directDispatches, ["done", "failed", "relayed", "cancelled"]),
        async () =>
          (
            await db
              .delete(schema.directDispatches)
              .where(
                and(
                  inArray(schema.directDispatches.status, ["done", "failed", "relayed", "cancelled"]),
                  lt(schema.directDispatches.updatedAt, cutoff),
                ),
              )
              .returning({ id: schema.directDispatches.id })
          ).length,
      );
      await prune(
        "hub_dispatches",
        () => countWhere(schema.hubDispatches, ["done", "failed", "cancelled"]),
        async () =>
          (
            await db
              .delete(schema.hubDispatches)
              .where(
                and(
                  inArray(schema.hubDispatches.status, ["done", "failed", "cancelled"]),
                  lt(schema.hubDispatches.updatedAt, cutoff),
                ),
              )
              .returning({ id: schema.hubDispatches.id })
          ).length,
      );
      await prune(
        "context_dispatch_snapshots",
        countSnapshots,
        async () =>
          (
            await db
              .delete(schema.contextDispatchSnapshots)
              .where(lt(schema.contextDispatchSnapshots.createdAt, cutoff))
              .returning({ id: schema.contextDispatchSnapshots.id })
          ).length,
      );
      await prune(
        "image_regen_jobs",
        () => countWhere(schema.imageRegenJobs, ["done", "failed"]),
        async () =>
          (
            await db
              .delete(schema.imageRegenJobs)
              .where(
                and(
                  inArray(schema.imageRegenJobs.status, ["done", "failed"]),
                  lt(schema.imageRegenJobs.updatedAt, cutoff),
                ),
              )
              .returning({ id: schema.imageRegenJobs.id })
          ).length,
      );
      // 链/讨论终态：先删子行再删父行（子查询）。
      const oldChainIds = db
        .select({ id: schema.chainRuns.id })
        .from(schema.chainRuns)
        .where(
          and(
            inArray(schema.chainRuns.status, ["done", "failed", "cancelled"]),
            lt(schema.chainRuns.updatedAt, cutoff),
          ),
        );
      const oldDiscussionIds = db
        .select({ id: schema.discussionRuns.id })
        .from(schema.discussionRuns)
        .where(
          and(
            inArray(schema.discussionRuns.status, ["done", "cancelled", "failed"]),
            lt(schema.discussionRuns.updatedAt, cutoff),
          ),
        );
      const chainStepCount = (await db.select({ id: schema.chainSteps.id }).from(schema.chainSteps).where(inArray(schema.chainSteps.chainId, oldChainIds))).length;
      const discussionTurnCount = (await db.select({ id: schema.discussionTurns.id }).from(schema.discussionTurns).where(inArray(schema.discussionTurns.discussionId, oldDiscussionIds))).length;
      if (!args.dryRun) {
        await db.delete(schema.chainSteps).where(inArray(schema.chainSteps.chainId, oldChainIds));
        await db.delete(schema.discussionTurns).where(inArray(schema.discussionTurns.discussionId, oldDiscussionIds));
      }
      deleted.push({ name: "chain_steps", rows: chainStepCount });
      deleted.push({ name: "discussion_turns", rows: discussionTurnCount });
      await prune(
        "chain_runs",
        async () => (await oldChainIds).length,
        async () =>
          (
            await db
              .delete(schema.chainRuns)
              .where(
                and(
                  inArray(schema.chainRuns.status, ["done", "failed", "cancelled"]),
                  lt(schema.chainRuns.updatedAt, cutoff),
                ),
              )
              .returning({ id: schema.chainRuns.id })
          ).length,
      );
      await prune(
        "discussion_runs",
        async () => (await oldDiscussionIds).length,
        async () =>
          (
            await db
              .delete(schema.discussionRuns)
              .where(
                and(
                  inArray(schema.discussionRuns.status, ["done", "cancelled", "failed"]),
                  lt(schema.discussionRuns.updatedAt, cutoff),
                ),
              )
              .returning({ id: schema.discussionRuns.id })
          ).length,
      );
      // 摘要版本每会话留最近 10 版。
      const versionRows = await db
        .select()
        .from(schema.summaryVersions)
        .orderBy(desc(schema.summaryVersions.version));
      const sessionRowsForSummary = await db.select().from(schema.sessions);
      const currentVersionIds = new Set<number>();
      for (const sess of sessionRowsForSummary) {
        const match = versionRows.find((row) => row.sessionId === sess.id && row.summary === sess.contextSummary && row.upToMessageId === sess.summaryUpToMessageId);
        if (match) currentVersionIds.add(match.id);
      }
      const keepPerSession = new Map<number, number>();
      const pruneVersionIds: number[] = [];
      for (const row of versionRows) {
        if (currentVersionIds.has(row.id)) continue;
        const kept = keepPerSession.get(row.sessionId) ?? 0;
        if (kept >= 10) pruneVersionIds.push(row.id);
        else keepPerSession.set(row.sessionId, kept + 1);
      }
      if (!args.dryRun) {
        for (let i = 0; i < pruneVersionIds.length; i += 400) {
          await db
            .delete(schema.summaryVersions)
            .where(inArray(schema.summaryVersions.id, pruneVersionIds.slice(i, i + 400)));
        }
      }
      deleted.push({ name: "summary_versions", rows: pruneVersionIds.length });
      // 超期废稿/被替换旧图附件 + 无引用 blob。
      const staleAttachments = await db
        .select()
        .from(schema.attachments)
        .where(
          and(
            isNull(schema.attachments.messageId),
            lt(schema.attachments.createdAt, cutoff),
          ),
        );
      let staleDeleted = staleAttachments.length;
      if (!args.dryRun && staleAttachments.length > 0) {
        const removedKeys: string[] = [];
        staleDeleted = 0;
        for (const row of staleAttachments) {
          const removed = await db.delete(schema.attachments).where(and(eq(schema.attachments.id, row.id), isNull(schema.attachments.messageId))).returning({ id: schema.attachments.id });
          if (removed.length > 0) { staleDeleted += 1; removedKeys.push(row.blobKey); }
        }
        for (const key of new Set(removedKeys)) {
          await db.insert(schema.blobGcQueue).values({ blobKey: key, reason: "维护清理废稿附件", status: "pending" }).onConflictDoNothing();
        }
        await processBlobGc(ctx, 100).catch(backgroundError("维护 blob GC", undefined));
      }
      deleted.push({ name: "stale_attachments", rows: staleDeleted });
      deleted.push({ name: "stale_attachment_files", rows: new Set(staleAttachments.map((row) => row.blobKey)).size });
      let ftsRebuilt = false;
      if (args.rebuildFts && !args.dryRun) {
        await db.run(sql`DELETE FROM messages_fts`);
        await db.run(sql`INSERT INTO messages_fts (rowid, content, sender_name) SELECT id, content, sender_name FROM messages`);
        const [mainCount] = await db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM messages`);
        const [ftsCount] = await db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM messages_fts`);
        const [missing] = await db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM messages m LEFT JOIN messages_fts f ON f.rowid = m.id WHERE f.rowid IS NULL`);
        if ((mainCount?.n ?? 0) !== (ftsCount?.n ?? 0) || (missing?.n ?? 0) !== 0) {
          throw new Error(`FTS 重建验收失败：主表 ${mainCount?.n ?? 0} 行、索引 ${ftsCount?.n ?? 0} 行、缺失 ${missing?.n ?? 0} 行`);
        }
        ftsRebuilt = true;
      }
      if (!args.dryRun) ctx.invalidateQueries();
      return { dryRun: args.dryRun, deleted, ftsRebuilt };
    },
  }),


  createPlan: defineAction({
    description: "计划模式：把一条多步骤/高成本指令先拆成可编辑计划（步骤、成员、工具、预算、预计产物），状态 awaiting_confirmation，确认前不派发、不计费。接力句式按 @ 位置拆步，普通指令按所选成员拆一步。",
    request: z.object({
      sessionId: z.number().int().positive(),
      content: z.string().trim().min(1).max(4000),
      targetMemberIds: z.array(z.number().int().positive()).max(20).default([]),
      budgetTokens: z.number().int().min(0).nullable().default(null),
      title: z.string().trim().max(120).default(""),
    }),
    response: z.object({ plan: planSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const members = await loadMembers(ctx);
      const parsed = parseChain(args.content, members, "auto");
      type StepDraft = { title: string; instruction: string; memberIds: number[] };
      let drafts: StepDraft[] = [];
      if (parsed && parsed.length > 1) {
        const byGroup = new Map<number, typeof parsed>();
        for (const step of parsed) { const list = byGroup.get(step.groupIndex) ?? []; list.push(step); byGroup.set(step.groupIndex, list); }
        drafts = [...byGroup.entries()].sort((a,b)=>a[0]-b[0]).map(([group, steps]) => ({
          title: `第 ${group} 步`, instruction: steps[0]?.instruction ?? args.content,
          memberIds: steps.map((st)=>st.member.id),
        }));
      } else {
        const mentioned = mentionedTargets(maskProtectedText(args.content), members).map((e)=>e.member.id);
        const ids = mentioned.length > 0 ? mentioned : args.targetMemberIds;
        const host = members.find((m)=>m.isHost);
        drafts = [{ title: "第 1 步", instruction: args.content, memberIds: ids.length > 0 ? ids : (host ? [host.id] : []) }];
      }
      const title = args.title || args.content.replace(/\s+/g, " ").slice(0, 40);
      const [plan] = await db.insert(schema.planRuns).values({
        sessionId: session.id, title, goal: args.content, status: "awaiting_confirmation",
        sourceContent: args.content, budgetTokens: args.budgetTokens ?? session.costBudgetTokens ?? null,
      }).returning();
      if (!plan) throw new Error("计划没能创建");
      const statements: BatchItem<"sqlite">[] = drafts.map((draft, index) => db.insert(schema.planSteps).values({
        planId: plan.id, stepIndex: index + 1, title: draft.title, instruction: draft.instruction,
        memberIds: JSON.stringify(draft.memberIds), toolsEnabled: session.toolsEnabled,
        expectedOutput: "结论先行，交付物单独成块可直接取用",
        estimatedTokens: estimateTokens(draft.instruction) + 8000 * Math.max(1, draft.memberIds.length),
        status: "draft",
      }));
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id));
      ctx.invalidateQueries();
      return { plan: toPlan(plan, steps, members) };
    },
  }),

  updatePlan: defineAction({
    description: "编辑计划标题/目标/预算/步骤（成员、工具、预计产物）；修改后回到 awaiting_confirmation，需重新确认才执行。",
    request: z.object({
      planId: z.number().int().positive(),
      title: z.string().trim().max(120).optional(),
      goal: z.string().trim().max(4000).optional(),
      budgetTokens: z.number().int().min(0).nullable().optional(),
      steps: z.array(z.object({
        title: z.string().trim().min(1).max(120), instruction: z.string().trim().min(1).max(4000),
        memberIds: z.array(z.number().int().positive()).min(1).max(20),
        toolsEnabled: z.boolean().default(false), expectedOutput: z.string().trim().max(500).default(""),
      })).min(1).max(12).optional(),
    }),
    response: z.object({ plan: planSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const [plan] = await db.select().from(schema.planRuns).where(eq(schema.planRuns.id, args.planId)).limit(1);
      if (!plan) throw new Error("找不到这个计划");
      if (plan.status === "done" || plan.status === "cancelled") throw new Error("已结束或已取消的计划不能再编辑，请新建计划");
      if (plan.status === "running") throw new Error("计划正在执行，先暂停再编辑");
      // 先 CAS 认领编辑（状态白名单）：并发下计划刚变终态/
      // running 时不替换步骤，避免复活已结束计划。
      const [claimedEdit] = await db.update(schema.planRuns).set({
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.goal !== undefined ? { goal: args.goal } : {}),
        ...(args.budgetTokens !== undefined ? { budgetTokens: args.budgetTokens } : {}),
        status: "awaiting_confirmation", updatedAt: new Date(),
      }).where(and(eq(schema.planRuns.id, plan.id), inArray(schema.planRuns.status, ["draft", "awaiting_confirmation", "paused", "failed"]))).returning({ id: schema.planRuns.id });
      if (!claimedEdit) throw new Error("计划状态刚变化，这次编辑没保存，请刷新后再试");
      if (args.steps) {
        const statements: BatchItem<"sqlite">[] = [
          db.delete(schema.planSteps).where(eq(schema.planSteps.planId, plan.id)),
        ];
        args.steps.forEach((step, index) => statements.push(db.insert(schema.planSteps).values({
          planId: plan.id, stepIndex: index + 1, title: step.title, instruction: step.instruction,
          memberIds: JSON.stringify(step.memberIds), toolsEnabled: step.toolsEnabled,
          expectedOutput: step.expectedOutput, estimatedTokens: estimateTokens(step.instruction) + 8000 * step.memberIds.length,
          status: "draft",
        })));
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      const [fresh] = await db.select().from(schema.planRuns).where(eq(schema.planRuns.id, plan.id)).limit(1);
      const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id));
      ctx.invalidateQueries();
      return { plan: toPlan(fresh ?? plan, steps, members) };
    },
  }),

  controlPlan: defineAction({
    description: "控制计划：confirm 确认执行、pause 暂停后续步骤（上游已开始仍可能计费）、cancel 取消、retryStep 只重试失败步骤、addBudget 追加预算后继续。",
    privileged: [privileged.hubHttp, privileged.apiHttp, privileged.secretCrypto, privileged.blobRead, privileged.hubUpload, privileged.hubMediaDownload],
    request: z.object({
      planId: z.number().int().positive(),
      action: z.enum(["confirm", "pause", "cancel", "retryStep", "addBudget"]),
      stepId: z.number().int().positive().nullable().default(null),
      addTokens: z.number().int().min(1000).max(2000000).default(100000),
    }),
    response: z.object({ plan: planSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const members = await loadMembers(ctx);
      const [plan] = await db.select().from(schema.planRuns).where(eq(schema.planRuns.id, args.planId)).limit(1);
      if (!plan) throw new Error("找不到这个计划");
      if (args.action === "confirm") {
        // 仅 awaiting_confirmation 可确认：先 CAS 改 running，
        // 成功后再把 draft 步骤改 pending 并推进。并发两次
        // confirm 只有一个能转移；cancelled/done 不可复活。
        const [claimed] = await db.update(schema.planRuns).set({ status: "running", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), eq(schema.planRuns.status, "awaiting_confirmation"))).returning({ id: schema.planRuns.id });
        if (!claimed) {
          const [current] = await db.select({ status: schema.planRuns.status }).from(schema.planRuns).where(eq(schema.planRuns.id, plan.id)).limit(1);
          if (current?.status === "running") throw new Error("计划已经在执行中，不用重复确认");
          throw new Error("这个计划不在待确认状态，不能确认执行");
        }
        await db.update(schema.planSteps).set({ status: "pending", updatedAt: new Date() }).where(and(eq(schema.planSteps.planId, plan.id), eq(schema.planSteps.status, "draft")));
        await advancePlans(ctx).catch(backgroundError("计划推进", 0));
      } else if (args.action === "pause") {
        if (plan.status !== "running" && plan.status !== "paused") throw new Error("只有执行中或已暂停的计划可以暂停");
        await db.update(schema.planRuns).set({ status: "paused", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), inArray(schema.planRuns.status, ["running", "paused"])));
      } else if (args.action === "cancel") {
        if (plan.status === "done" || plan.status === "cancelled") throw new Error("已结束或已取消的计划不能再取消");
        const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id));
        for (const step of steps) {
          if (step.userMessageId && step.status === "running") {
            const [msg] = await db.select().from(schema.messages).where(eq(schema.messages.id, step.userMessageId)).limit(1);
            if (msg) await cancelExecutions(ctx, msg, null, "cancelled", "计划已取消");
          }
        }
        await db.batch([
          db.update(schema.planSteps).set({ status: "cancelled", updatedAt: new Date() }).where(and(eq(schema.planSteps.planId, plan.id), inArray(schema.planSteps.status, ["draft","pending","running","failed"]))),
          db.update(schema.planRuns).set({ status: "cancelled", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), inArray(schema.planRuns.status, ["draft", "awaiting_confirmation", "running", "paused", "failed"]))),
        ]);
      } else if (args.action === "retryStep") {
        if (!["paused", "running", "failed", "draft"].includes(plan.status)) throw new Error("这个计划当前状态不能重试步骤");
        const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id)).orderBy(asc(schema.planSteps.stepIndex), asc(schema.planSteps.id));
        const target = args.stepId !== null ? steps.find((st)=>st.id===args.stepId) : steps.find((st)=>st.status==="failed");
        if (!target || target.status !== "failed") throw new Error("没有可重试的失败步骤");
        // 顺序门：只能重试最早的未完成步，跳过中间失败步重试
        // 后面的步骤会被推进器拦下，先把前面的步处理掉。
        const head = steps.find((st) => st.status !== "done" && st.status !== "skipped");
        if (head && head.id !== target.id) throw new Error(`请先重试第 ${head.stepIndex} 步「${head.title}」，计划按顺序推进，不能跳步`);
        const [claimedStep] = await db.update(schema.planSteps).set({ status: "pending", error: null, userMessageId: null, replyMessageId: null, updatedAt: new Date() }).where(and(eq(schema.planSteps.id, target.id), eq(schema.planSteps.status, "failed"))).returning({ id: schema.planSteps.id });
        if (!claimedStep) throw new Error("没有可重试的失败步骤");
        await db.update(schema.planRuns).set({ status: "running", updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), inArray(schema.planRuns.status, ["paused", "running", "failed", "draft"])));
        await advancePlans(ctx).catch(backgroundError("计划推进", 0));
      } else if (args.action === "addBudget") {
        if (plan.status === "done" || plan.status === "cancelled") throw new Error("已结束或已取消的计划不能再追加预算，请新建计划");
        const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id));
        const failedSteps = steps.filter((st) => st.status === "failed");
        // paused 且存在 failed 步骤：无论后面是否还有 pending/
        // draft/running，都先把全部 failed 重置为 pending 再
        // 续跑。只在「没有可推进步骤」时重置会跳过中间失败步
        // 先发后面的 pending（顺序门也会拦下并再次暂停），
        // 追加预算就续不起来。
        if (plan.status === "paused" && failedSteps.length > 0) {
          await db.update(schema.planSteps).set({ status: "pending", error: null, userMessageId: null, replyMessageId: null, updatedAt: new Date() }).where(and(eq(schema.planSteps.planId, plan.id), eq(schema.planSteps.status, "failed")));
        }
        const nextStatus = plan.status === "paused" ? "running" : plan.status;
        await db.update(schema.planRuns).set({ budgetTokens: sql`COALESCE(${schema.planRuns.budgetTokens}, 0) + ${args.addTokens}`, status: nextStatus, updatedAt: new Date() }).where(and(eq(schema.planRuns.id, plan.id), inArray(schema.planRuns.status, ["draft", "awaiting_confirmation", "running", "paused", "failed"])));
        // awaiting_confirmation 只加预算不推进，等用户确认。
        if (plan.status !== "awaiting_confirmation") {
          await advancePlans(ctx).catch(backgroundError("计划推进", 0));
        }
      }
      const [fresh] = await db.select().from(schema.planRuns).where(eq(schema.planRuns.id, plan.id)).limit(1);
      const steps = await db.select().from(schema.planSteps).where(eq(schema.planSteps.planId, plan.id));
      ctx.invalidateQueries();
      return { plan: toPlan(fresh ?? plan, steps, members) };
    },
  }),

  createCheckpoint: defineAction({
    description: "创建检查点：记录被采纳结论/证据消息、当前摘要版本与覆盖点，可从检查点分支或回滚摘要；已发出的外部操作与费用不会回滚。",
    request: z.object({
      sessionId: z.number().int().positive(),
      title: z.string().trim().min(1).max(120),
      note: z.string().trim().max(2000).default(""),
      messageId: z.number().int().positive().nullable().default(null),
      evidenceMessageIds: z.array(z.number().int().positive()).max(20).default([]),
    }),
    response: z.object({ checkpoint: checkpointSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const session = await loadSession(ctx, args.sessionId);
      const referencedIds = [...new Set([
        ...(args.messageId !== null ? [args.messageId] : []),
        ...args.evidenceMessageIds,
      ])];
      if (referencedIds.length > 0) {
        const owned = await db.select({ id: schema.messages.id }).from(schema.messages).where(and(eq(schema.messages.sessionId, session.id), inArray(schema.messages.id, referencedIds)));
        const ownedIds = new Set(owned.map((row) => row.id));
        const missing = referencedIds.filter((id) => !ownedIds.has(id));
        if (missing.length > 0) {
          throw new Error(`检查点引用的消息不属于本会话或不存在：${missing.map((id) => `#${id}`).join("、")}`);
        }
      }
      const [created] = await db.insert(schema.checkpoints).values({
        sessionId: session.id, title: args.title, note: args.note, messageId: args.messageId,
        summaryVersion: await latestSummaryVersion(ctx, session.id),
        summaryText: session.contextSummary, summaryUpToMessageId: session.summaryUpToMessageId,
        evidenceMessageIds: JSON.stringify(args.evidenceMessageIds.length > 0 ? args.evidenceMessageIds : (args.messageId ? [args.messageId] : [])),
      }).returning();
      if (!created) throw new Error("检查点没能创建");
      ctx.invalidateQueries();
      return { checkpoint: toCheckpoint(created) };
    },
  }),

  restoreCheckpointSummary: defineAction({
    description: "把会话摘要回滚到检查点记录的版本（落 rollback 版本）；只回滚摘要，不撤销已发出的外部操作与费用。",
    request: z.object({ checkpointId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), version: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [cp] = await db.select().from(schema.checkpoints).where(eq(schema.checkpoints.id, args.checkpointId)).limit(1);
      if (!cp) throw new Error("找不到这个检查点");
      if (!cp.summaryText.trim() || cp.summaryUpToMessageId === null) throw new Error("这个检查点没有记录摘要，无法回滚摘要");
      const session = await loadSession(ctx, cp.sessionId);
      const [latestV] = await db.select({ version: schema.summaryVersions.version }).from(schema.summaryVersions).where(eq(schema.summaryVersions.sessionId, session.id)).orderBy(desc(schema.summaryVersions.version)).limit(1);
      const version = (latestV?.version ?? 0) + 1;
      await db.batch([
        db.insert(schema.summaryVersions).values({ sessionId: session.id, version, summary: cp.summaryText, upToMessageId: cp.summaryUpToMessageId, source: "rollback", sourceRevision: (session.summarySourceRevision ?? 0) + 1 }),
        db.update(schema.sessions).set({ contextSummary: cp.summaryText, summaryUpToMessageId: cp.summaryUpToMessageId, summaryUpdatedAt: new Date(), summaryStatus: "ready", summaryRequestedUpToMessageId: null, summaryRequestedAt: null, summaryRequestId: null, summarySourceRevision: (session.summarySourceRevision ?? 0) + 1, updatedAt: new Date() }).where(eq(schema.sessions.id, session.id)),
      ]);
      ctx.invalidateQueries();
      return { ok: true as const, version };
    },
  }),

  exportAllData: defineAction({
    description:
      "导出会话与配置清单 JSON（不是可恢复灾备）：全部会话/消息（含编辑历史、思考、工具轨迹）/附件清单/成员配置（不含任何 Key、密文与 Hub 密码）/全局背景/技能/摘要版本/审批/任务/派发/队列/计划/检查点/执行记录。附件只含清单与 blob 键、不含字节，无恢复入口；文件含正文与思考等敏感内容，请按敏感数据保存。",
    request: z.object({}),
    response: z.object({
      filename: z.string(),
      content: z.string(),
      mimeType: z.string(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await ensureSeed(ctx);
      const [members, sessions, messages, attachments, skills, versions, global, approvals, tasks, queued, chains, discussions, plans, planSteps, checkpoints, executions] =
        await Promise.all([
          db.select().from(schema.members),
          db.select().from(schema.sessions),
          db.select().from(schema.messages).orderBy(asc(schema.messages.id)),
          db.select().from(schema.attachments).orderBy(asc(schema.attachments.id)),
          db.select().from(schema.skills),
          db.select().from(schema.summaryVersions),
          loadGlobalContext(ctx),
          db.select().from(schema.approvals),
          db.select().from(schema.tasks),
          db.select().from(schema.queuedSends),
          db.select().from(schema.chainRuns),
          db.select().from(schema.discussionRuns),
          db.select().from(schema.planRuns),
          db.select().from(schema.planSteps),
          db.select().from(schema.checkpoints),
          db.select().from(schema.messageExecutions),
        ]);
      const stamp = new Date().toISOString().slice(0, 10);
      return {
        filename: `cy-ai-roundtable-export-${stamp}.json`,
        mimeType: "application/json",
        content: JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            note: "这是会话与配置清单导出，不是可恢复灾备：不含 API Key、密文、Hub 密码；附件只含清单与 blobKey，不含字节；无恢复入口。含正文/思考/上下文快照等敏感内容，请妥善保存。",
            globalContext: global,
            members: members.map((member) => ({
              id: member.id,
              name: member.name,
              role: member.role,
              kind: member.kind,
              providerType: member.providerType,
              modelName: member.modelName,
              modelOptions: member.modelOptions,
              selectedModel: member.selectedModel,
              accountName: member.accountName,
              endpointUrl: member.endpointUrl,
              connectionStatus: member.connectionStatus,
              enabled: member.enabled,
              hidden: member.hidden,
              isBuiltin: member.isBuiltin,
              isHost: member.isHost,
              soulText: member.soulText,
              identityDoc: member.identityDoc,
              color: member.color,
              symbol: member.symbol,
              sortOrder: member.sortOrder,
            })),
            sessions,
            messages,
            attachments: attachments.map((row) => ({
              id: row.id,
              messageId: row.messageId,
              sessionId: row.sessionId,
              blobKey: row.blobKey,
              filename: row.filename,
              mimeType: row.mimeType,
              sizeBytes: row.sizeBytes,
              kind: row.kind,
              origin: row.origin,
              textContent: row.textContent,
              createdAt: row.createdAt,
            })),
            skills,
            summaryVersions: versions,
            approvals, tasks, queuedSends: queued, chainRuns: chains, discussionRuns: discussions,
            planRuns: plans, planSteps, checkpoints, messageExecutions: executions,
          },
          null,
          2,
        ),
      };
    },
  }),

} satisfies ActionsModule;
