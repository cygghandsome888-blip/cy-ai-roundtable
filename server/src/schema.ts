// Drizzle schema for the AI roundtable space.
//
// members: the group roster. It is deliberately extensible — the three
// Muse seats (总管 cyggzhenshuai, 执行一号 liangzaizhenshuai, 执行二号
// xiaocaozhenshuai, reached through the user's own Muse Hub direct
// connection), the connected external vendor seats (DeepSeek, 智谱 GLM,
// OpenAI, Gemini, plus OpenAI/Gemini image seats) and Wang are seeded /
// reconciled by the actions layer, and the user can add, edit, disable,
// and delete their own model members afterwards. An external seat's
// API-direct key, when the user saves one, is AES-GCM encrypted
// server-side only and never echoed to the client.
// sessions: independent conversations, each with its own title, messages
// and context. The member roster above is global and shared by every
// session. Messages from before multi-session support carry a null
// session_id until the actions layer files them into the default
// 「圆桌群聊」 session on first load.
// messages: the persistent group chat, scoped by session_id. User messages
// that call the host carry a host_status so the space can show
// 等待处理 / 正在处理 / 已回复 while the main Muse agent picks them up
// through the published actions.

import {
index,
integer,
real,
sqliteTable,
text,
uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// 索引/唯一索引与 drizzle/*.sql 迁移一一对应声明（此前只在迁移
// SQL 里、schema.ts 没声明，drizzle-kit generate 会误删关键唯一
// 索引）。新增索引必须两边同步：迁移建、这里声明。

export const members = sqliteTable("members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  role: text("role").notNull().default(""),
  // ai = a model seat that can be called on; user = Wang's own seat.
  kind: text("kind", { enum: ["ai", "user"] }).notNull().default("ai"),
  // openai-image / gemini-image are the two image-generation seats,
  // separate from the OpenAI / Gemini text seats of the same vendor.
  providerType: text("provider_type", {
    enum: [
      "muse",
      "gemini",
      "groq",
      "zhipu",
      "openai_compatible",
      "openai-image",
      "gemini-image",
      "other",
      "user",
    ],
  })
    .notNull()
    .default("other"),
  modelName: text("model_name").notNull().default(""),
  // Generic per-member model picker: JSON array of
  // { modelName, label, shortLabel, note, enabled } the user can choose from
  // (GLM: glm-5.3-flash / glm-5.3; DeepSeek: deepseek-flash /
  // deepseek-v4-pro). Empty = fixed model, no picker. selectedModel is
  // the persisted choice; modelName mirrors it so every existing call
  // path uses the chosen model.
  modelOptions: text("model_options").notNull().default("[]"),
  selectedModel: text("selected_model").notNull().default(""),
  // A seat merged into another (the second GLM seat folded into the
  // single 智谱 GLM seat): hidden from the roster, disabled, and
  // mergedIntoId points at the surviving seat so old references
  // (direct sessions, queued targets, postMemberMessage) resolve to
  // it. History messages keep their senderName snapshot untouched.
  hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
  mergedIntoId: integer("merged_into_id"),
  // The Muse account behind a Muse seat (e.g. liangzaizhenshuai), used
  // for display and @-mentions. Null for non-Muse members.
  accountName: text("account_name"),
  // Stable Hub agent id behind a Muse seat, recorded on sync. Display
  // names are mutable (a new Hub agent first showed as "admin", then
  // was renamed to its real account name) — matching by id first keeps
  // a rename from minting a duplicate executor seat.
  hubAgentId: integer("hub_agent_id"),
  endpointUrl: text("endpoint_url"),
  // connected = the host replies in-space, or an external model (DeepSeek
  // first) the manager reaches by calling its real API through the
  // registered secure connector; hub = executor reached by the host
  // relaying through the user's Muse Hub, never shown as online;
  // pending = seat reserved, no real connection yet.
  connectionStatus: text("connection_status", {
    enum: ["connected", "hub", "pending"],
  })
    .notNull()
    .default("pending"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  isBuiltin: integer("is_builtin", { mode: "boolean" }).notNull().default(false),
  isHost: integer("is_host", { mode: "boolean" }).notNull().default(false),
  // 灵魂/角色文本：edited in the command console. For Muse seats an edit
  // queues a sync (soul_sync_status "pending") that the manager applies
  // to the account via Hub, then marks "synced". Connected external
  // models keep it "local": the manager passes it as the system/role
  // text on each API call. Pending seats keep it until connected.
  soulText: text("soul_text").notNull().default(""),
  soulSyncStatus: text("soul_sync_status", {
    enum: ["local", "pending", "synced"],
  })
    .notNull()
    .default("local"),
  // 成员身份文档（混合方案，2026-12-20 Wang 批准）：每成员一份
  // Markdown 文档存 DB，类似 Codex AGENTS.md / Claude CLAUDE.md，
  // 指挥台可查看编辑、恢复默认。外部 API 无状态，派发时把文档
  // 注入 system 固定前缀（利于 prompt 缓存）；Muse 成员有状态，
  // 每会话首次派发完整发送、后续增量不重复（已送达哈希记
  // app_meta identity-doc-sent:<memberId>:<sessionId>，文档改过
  // 哈希不一致时下次派发自动补发完整版）。identityDocIsDefault
  // 为 true 时文档由成员名/角色/名单自动生成并随之刷新，用户
  // 编辑后为 false、不再被自动覆盖。生图座位有文档但不注入
  // （保持生图 prompt 干净）。
  identityDoc: text("identity_doc").notNull().default(""),
  identityDocIsDefault: integer("identity_doc_is_default", {
    mode: "boolean",
  })
    .notNull()
    .default(true),
  identityDocUpdatedAt: integer("identity_doc_updated_at", {
    mode: "timestamp_ms",
  }),
  // Facts the space cannot read itself (Hub 额度/在线状态， or a connected
  // model's API 余额）: only ever
  // written by the manager through updateMemberSync, shown with their
  // sync time. Null means never synced — the UI says so, no invented
  // numbers.
  quotaText: text("quota_text"),
  hubStatusText: text("hub_status_text"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
  // API 直连：外部座位可在指挥台填一次 API Key，AES-GCM 加密后只存
  // 服务端、永不回显（同 Hub 密码模式）。填了且接口地址与保存时一致
  // 的座位，@它时空间后台直接调用其 API 并行返回，不经总管中转；没填
  // 的保持总管中转兜底。apiKeyEndpointUrl 记录保存时的接口地址：地址
  // 被改到别处后已存 Key 不会发往新地址，必须重新填写。
  apiKeyCipher: text("api_key_cipher"),
  apiKeyIv: text("api_key_iv"),
  apiKeyEncKey: text("api_key_enc_key"),
  apiKeyEndpointUrl: text("api_key_endpoint_url"),
  apiDirectLastOkAt: integer("api_direct_last_ok_at", {
    mode: "timestamp_ms",
  }),
  apiDirectLastError: text("api_direct_last_error"),
  // 直连健康：最近一次耗时、平均耗时（成功样本）、成功/失败计数与
  // 最近失败时间。只由真实直连调用结果更新，成员页如实显示。
  apiDirectLastMs: integer("api_direct_last_ms"),
  apiDirectAvgMs: integer("api_direct_avg_ms"),
  apiDirectSuccessCount: integer("api_direct_success_count").notNull().default(0),
  apiDirectFailCount: integer("api_direct_fail_count").notNull().default(0),
  apiDirectLastFailAt: integer("api_direct_last_fail_at", { mode: "timestamp_ms" }),
  // 直连推理程度（指挥台可调，默认 high）：high/medium 开思考并传
  // reasoning_effort，low 关思考求快。座位不支持某参数时直连调用会
  // 去掉可选参数重试一次，不因参数不兼容而失败。
  apiReasoningEffort: text("api_reasoning_effort", {
    enum: ["low", "medium", "high"],
  })
    .notNull()
    .default("high"),
  // 估算校准：真实 usage_input_tokens / 发送时估算 的比值做指数
  // 移动平均（钳制 0.5–2），只由真实 API 返回更新；圆环与超窗
  // 判断用校准后估算，样本数如实显示，不编造精度。
  usageCalibration: real("usage_calibration").notNull().default(1),
  usageCalibrationSamples: integer("usage_calibration_samples")
    .notNull()
    .default(0),
  color: text("color").notNull().default("#64748b"),
  symbol: text("symbol").notNull().default("A"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    uniqueIndex("members_account_name_unique").on(table.accountName).where(sql`${table.accountName} IS NOT NULL`),
    uniqueIndex("members_hub_agent_id_unique").on(table.hubAgentId).where(sql`${table.hubAgentId} IS NOT NULL`),
  ]);

export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default("新会话"),
  // Set on 1v1 direct sessions opened from the command console: the one
  // member that session talks to.
  directMemberId: integer("direct_member_id"),
  // 分支来源：从哪个会话的哪条消息分支出来（整会话分支时消息为空）。
  // 左侧列表据此标「分支」，两个会话之后独立演进。
  forkedFromSessionId: integer("forked_from_session_id"),
  forkedFromMessageId: integer("forked_from_message_id"),
  // JSON object { memberId: modelName }: this session's model choice
  // per vendor seat, overriding the member's global default selection.
  modelSelections: text("model_selections").notNull().default("{}"),
  // 上下文管理（Codex / Claude Code 式分层）：pinnedContext 是用户钉住
  // 的背景，永远随外部 API 调用发送、压缩不丢；contextSummary 是早期
  // 对话的压缩摘要（总管真实生成后经 action 写回，或用户手动编辑），
  // summaryUpToMessageId 记录它覆盖到哪条消息，之后发给模型的上下文
  // = 置顶 + 摘要 + 该消息之后的消息原文 + 用户新问题原文。原始消息
  // 永远保留在界面里，压缩只影响发给模型的上下文。
  pinnedContext: text("pinned_context").notNull().default(""),
  contextSummary: text("context_summary").notNull().default(""),
  summaryUpToMessageId: integer("summary_up_to_message_id"),
  summaryUpdatedAt: integer("summary_updated_at", { mode: "timestamp_ms" }),
  // none = 无摘要；pending = 已请求总管生成摘要（手动点压缩或超阈值
  // 自动请求），summaryRequestedUpToMessageId 是这次要压到的位置；
  // ready = 摘要可用。
  summaryStatus: text("summary_status", {
    enum: ["none", "pending", "ready"],
  })
    .notNull()
    .default("none"),
  summaryRequestedUpToMessageId: integer("summary_requested_up_to_message_id"),
  // 压缩请求时间与摘要正文更新时间分离：仅仅发起请求不能改
  // summaryUpdatedAt，否则 Hub 水位误判摘要已更新、全体成员被
  // 打回精简背景并丢回读/索引。summaryUpdatedAt 只在正文真更新时写。
  summaryRequestedAt: integer("summary_requested_at", { mode: "timestamp_ms" }),
  summaryRequestId: text("summary_request_id"),
  summarySourceRevision: integer("summary_source_revision").notNull().default(0),
  draftRevision: integer("draft_revision").notNull().default(0),
  costBudgetTokens: integer("cost_budget_tokens"),
  planModeEnabled: integer("plan_mode_enabled", { mode: "boolean" }).notNull().default(false),
  // 发送范围（按会话记住）：full 完整会话 / member 仅与该成员相关 /
  // question 仅当前问题（置顶背景永远包含）。
  contextScope: text("context_scope", {
    enum: ["full", "member", "question"],
  })
    .notNull()
    .default("full"),
  // 用量阈值（估算 token）：达到 warn 变色提醒，达到 compact 建议/
  // 自动请求压缩。外部模型上下文普遍 256k-1M，默认不设太小。
  contextWarnTokens: integer("context_warn_tokens").notNull().default(60000),
  contextCompactTokens: integer("context_compact_tokens")
    .notNull()
    .default(100000),
  // 治理：置顶/归档、草稿与回复者选择按会话持久化、第二轮互评开关
  // （默认关，用户可选开）、讨论模板名。
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  draftText: text("draft_text").notNull().default(""),
  draftTargetIds: text("draft_target_ids").notNull().default("[]"),
  debateEnabled: integer("debate_enabled", { mode: "boolean" }).notNull().default(false),
  // 联网/工具开关（Codex 式智能体）：默认关、按会话记住。开启后
  // 外部文本座位的请求带 tools 定义，模型自己决定调用只读工具
  // （联网搜索/读网页/当前时间/查会话历史），空间后端执行并回喂，
  // 循环上限 6 步。Muse 座位本身有工具，不受此开关影响。
  toolsEnabled: integer("tools_enabled", { mode: "boolean" }).notNull().default(false),
  // 回读原文：JSON 数组 of messageId。模型回复里写 [[回读:#id]]
  // 或用户在消息上点「钉入」后记在这里，下一次组装把这些旧消息
  // 原文补进上下文（【回读原文】段），发送后清空。压缩后模型
  // 不再只能靠摘要猜细节。
  recallMessageIds: text("recall_message_ids").notNull().default("[]"),
  templateName: text("template_name").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    uniqueIndex("sessions_direct_member_unique").on(table.directMemberId).where(sql`${table.directMemberId} IS NOT NULL`),
  ]);

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id"),
  senderType: text("sender_type", { enum: ["user", "member", "system"] }).notNull(),
  memberId: integer("member_id"),
  // Snapshot of the sender's display name, so history survives member edits
  // and deletions.
  senderName: text("sender_name").notNull().default(""),
  content: text("content").notNull(),
  // JSON array of member ids the user called on for this message.
  targetMemberIds: text("target_member_ids").notNull().default("[]"),
  // JSON object { memberId: modelName }: the model chosen for each
  // called member at send time (picker selection, or an @GLM-5.3-style
  // override). The dispatch queue reports it as that member's
  // modelName and the reply is labelled with it, so changing the
  // picker afterwards never rewrites what a queued call uses.
  targetModels: text("target_models").notNull().default("{}"),
  // Label of the model that actually produced a member reply (e.g.
  // GLM-5.3), shown as a small grey note beside the vendor name.
  // Empty for user/system/Muse messages.
  senderModel: text("sender_model").notNull().default(""),
  // Dispatch-queue status, set on user messages that call any reachable
  // Muse seat (the host, and/or a Hub-relayed executor).
  hostStatus: text("host_status", {
    enum: ["pending", "processing", "replied", "failed", "cancelled"],
  }),
  replyToId: integer("reply_to_id"),
  // 引用回复（Codex / Claude Code 式）：用户引用某条消息（成员回答
  // 或自己的问题，可只引用选中的一段文字）发送时，记下被引用消息
  // id、发送者名快照与摘录。界面在新消息顶部显示引用块、点击跳回
  // 原消息高亮；发给成员时引用内容标明出处进上下文。原消息被删
  // 后摘录快照仍在，引用块只是不能再跳转。
  quoteMessageId: integer("quote_message_id"),
  quoteSenderName: text("quote_sender_name").notNull().default(""),
  quoteExcerpt: text("quote_excerpt").notNull().default(""),
  quotesJson: text("quotes_json").notNull().default(""),
  // 多引用（2026-12-20）：一条消息可引用多条/多段，JSON 数组
  // [{messageId,senderName,excerpt}]（上限 8）。上面三个单引用列
  // 保留为第一条引用的镜像，旧路径（生图提炼/导出）不破；新路径
  // 一律读 quotesJson，空时回退单引用列（历史消息）。
  // 发送时实际组装的上下文快照（仅调用外部模型的 user 消息）：JSON，
  // 含范围、每位被叫成员的摘要/置顶/原文条数/估算 token 与组装后
  // 完整文本，供「发送预览」点开查看，也让队列按当时组装的原文发送，
  // 不因事后压缩或改设置而漂移。contextEstimatedTokens 是其中最大
  // 的一位成员的估算量级，列表里直接显示。
  contextScope: text("context_scope", {
    enum: ["full", "member", "question"],
  })
    .notNull()
    .default("full"),
  contextSnapshot: text("context_snapshot").notNull().default(""),
  contextEstimatedTokens: integer("context_estimated_tokens"),
  // 旧版本标记：编辑已发送问题重新生成后，该问题之后的旧回复（及
  // 重新生成时被替换的成员回复）标 superseded——不进新上下文、不
  // 参与等待/队列判断，但保留在界面可展开查看，不销毁数据。
  supersededAt: integer("superseded_at", { mode: "timestamp_ms" }),
  // 编辑历史：JSON 数组 [{content, editedAt}]，编辑问题时把旧内容
  // 存进来，界面可看「已编辑」与旧版本。
  editHistory: text("edit_history").notNull().default("[]"),
  // 真实用量（API 返回才有，Hub/中转没有就不编造）：输入/输出/总
  // token、耗时、路线（api-direct/hub/relay/host）、思考过程原文
  // （直连流式 reasoning，可折叠查看）、流式部分回复标记、圆桌轮次
  // （review 第二轮互评 / synthesis 总管综合 / steer 转向补充）、
  // 选优标记时间。
  usageInputTokens: integer("usage_input_tokens"),
  usageOutputTokens: integer("usage_output_tokens"),
  usageTotalTokens: integer("usage_total_tokens"),
  durationMs: integer("duration_ms"),
  route: text("route").notNull().default(""),
  reasoningText: text("reasoning_text").notNull().default(""),
  isPartial: integer("is_partial", { mode: "boolean" }).notNull().default(false),
  roundKind: text("round_kind").notNull().default(""),
  pickedAt: integer("picked_at", { mode: "timestamp_ms" }),
  // 工具调用快照与轨迹：用户消息记发送时会话的联网/工具开关
  // （排队/重试/改走中转都按当时快照，不因事后改开关漂移）；
  // 成员回复记工具轨迹 JSON [{step,tool,argsSummary,
  // resultSummary,durationMs,ok}]，界面可折叠查看每一步调了
  // 什么、结果摘要与耗时。没开工具时为空。
  toolsEnabled: integer("tools_enabled", { mode: "boolean" }).notNull().default(false),
  toolTrace: text("tool_trace").notNull().default(""),
  // 技能包快照：这条用户消息发送时实际加载的技能（自动匹配或
  // /skill 手动指定），只对外部文本座位生效（Muse 座位自带技能、
  // 生图座位不吃 system 指令）。skillName 是发送时名称快照，
  // 技能之后改名/删除不影响历史显示；指令全文在 contextSnapshot
  // 的组装里，发送预览可见。
  skillId: integer("skill_id"),
  skillName: text("skill_name").notNull().default(""),
  // 幂等防重键（唯一索引，空值不限）：流水线步骤用户消息
  // chain-step:<stepId>:attempt:<n>、Hub 回复 hub:<channel>:<hubMsgId>、
  // 链完成提示 chain-complete:<chainId>。并发推进/同步撞上同一键
  // 只落一条，杜绝重复派发与同一回复重复入库（2026-12-19 实证：
  // 步骤被重复派发 7 次、同一 Hub 回复入库两次）。
  sourceKey: text("source_key"),
  revision: integer("revision").notNull().default(1),
  clientRequestKey: text("client_request_key"),
  requestHash: text("request_hash").notNull().default(""),
  chainStepId: integer("chain_step_id"),
  chainAttempt: integer("chain_attempt"),
  // 讨论插话/话题绑定本场讨论（第三轮审查）：topic 范围只带
  // 本场插话，旧插话无归属默认不加入下一场。
  discussionId: integer("discussion_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("messages_session_id_idx").on(table.sessionId, table.id),
    index("messages_member_idx").on(table.memberId, table.id),
    index("messages_reply_to_idx").on(table.replyToId),
    uniqueIndex("messages_source_key_unique").on(table.sourceKey).where(sql`${table.sourceKey} IS NOT NULL`),
    uniqueIndex("messages_client_request_unique").on(table.sessionId, table.clientRequestKey).where(sql`${table.clientRequestKey} IS NOT NULL`),
    index("messages_host_status_idx").on(table.hostStatus, table.id),
    index("messages_session_host_idx").on(table.sessionId, table.hostStatus, table.id),
    index("messages_discussion_idx").on(table.discussionId, table.id),
  ]);

// 审批中心： items the manager writes when a member needs Wang's approval
// (spending, messaging outsiders, deleting, committing). Wang approves
// or rejects in the console; the decision then queues for the manager
// to relay to the requesting member via Hub (relay_status pending →
// relayed).
export const approvals = sqliteTable("approvals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  detail: text("detail").notNull().default(""),
  // The member asking for approval, when known.
  memberId: integer("member_id"),
  // Set when this row mirrors a Hub interaction card (approval center
  // direct connection): deciding it calls the Hub respond endpoint.
  hubInteractionId: integer("hub_interaction_id"),
  status: text("status", { enum: ["pending", "approved", "rejected"] })
    .notNull()
    .default("pending"),
  decisionNote: text("decision_note").notNull().default(""),
  decisionId: text("decision_id"),
  // unknown = 已向 Hub 发出但结果未知（超时/5xx/本地落账失败），
  // 重试前必须先 GET /api/interactions 对账，不得盲目再 POST。
  // SQLite 列是 TEXT 无 CHECK，加枚举值不需要迁移。
  decisionSyncStatus: text("decision_sync_status", { enum: ["none", "pending", "syncing", "synced", "failed", "unknown"] }).notNull().default("none"),
  decisionSyncError: text("decision_sync_error"),
  relayStatus: text("relay_status", { enum: ["none", "pending", "relayed"] })
    .notNull()
    .default("none"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
    index("approvals_status_idx").on(table.status, table.id),
    index("approvals_member_idx").on(table.memberId),
    uniqueIndex("approvals_decision_id_unique").on(table.decisionId).where(sql`${table.decisionId} IS NOT NULL`),
  ]);

// 任务看板： todo 待派 / doing 进行中 / done 已完成. The manager maintains
// it through actions as it dispatches work; Wang can also add and move
// tasks in the console.
export const tasks = sqliteTable("tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  detail: text("detail").notNull().default(""),
  assigneeMemberId: integer("assignee_member_id"),
  // Set when this row mirrors a Hub task-board task.
  hubTaskId: integer("hub_task_id"),
  status: text("status", { enum: ["todo", "doing", "done"] })
    .notNull()
    .default("todo"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
    index("tasks_status_idx").on(table.status, table.id),
    index("tasks_assignee_idx").on(table.assigneeMemberId),
  ]);

// Hub 直连配置（单行，id=1）：空间后台直接调用用户自托管 Muse Hub 的
// API，不再经总管传话。管理员密码由用户在指挥台输入一次，AES-GCM 加密
// 后只存服务端，永不回显给前端；登录换来的 JWT 缓存到过期前复用。
export const hubConfig = sqliteTable("hub_config", {
  id: integer("id").primaryKey(),
  baseUrl: text("base_url").notNull().default(""),
  username: text("username").notNull().default("admin"),
  passwordCipher: text("password_cipher"),
  passwordIv: text("password_iv"),
  encKey: text("enc_key"),
  jwt: text("jwt"),
  jwtExpiresAt: integer("jwt_expires_at", { mode: "timestamp_ms" }),
  generalChannelId: integer("general_channel_id"),
  lastError: text("last_error"),
  lastOkAt: integer("last_ok_at", { mode: "timestamp_ms" }),
  lastSyncAt: integer("last_sync_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per Muse member a user message was dispatched to directly
// through the Hub: which Hub channel/message it went to, so polling can
// pull that member's real reply back into the originating session.
// Rows are also created for Wang's questions asked directly in a Hub
// DM channel (inbound sync into the member's 1v1 session). A Hub
// generation failure lands as a system message in the channel and
// settles the row failed immediately; a late reply after a timeout
// is still pulled back into the originating session (bounded by the
// same agent's next dispatch so replies never cross), while rows
// the user explicitly stopped are never pulled back.
export const hubDispatches = sqliteTable("hub_dispatches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userMessageId: integer("user_message_id").notNull(),
  sessionId: integer("session_id").notNull(),
  memberId: integer("member_id").notNull(),
  hubAgentId: integer("hub_agent_id").notNull(),
  hubChannelId: integer("hub_channel_id").notNull(),
  hubMessageId: integer("hub_message_id").notNull(),
  // processing = 已被某个同步认领、正在拉回复入库（条件更新认领，
  // 并发 syncHub 不会把同一回复发两次）；认领超时可被重新认领。
  status: text("status", {
    enum: ["pending", "processing", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("pending"),
  error: text("error"),
  executionId: integer("execution_id"),
  messageRevision: integer("message_revision").notNull().default(1),
  // 流水线步骤派发的防重引用：(chain_step_id, chain_attempt,
  // member_id) 唯一索引，同一尝试只派发一次；重试 attempt+1 放行。
  chainStepId: integer("chain_step_id"),
  chainAttempt: integer("chain_attempt"),
  // Hub 回复附件同步完成时间：回复带的图片/文件转存进空间存储后
  // 记下；为空的已完成派发会在同步时补拉（历史丢附件的回复靠它
  // 补上），补拉确认无附件也记下，避免反复扫频道。
  attachmentsSyncedAt: integer("attachments_synced_at", {
    mode: "timestamp_ms",
  }),
  // 这条派发认领的 Hub 回复消息 id（唯一索引 channel+reply）：
  // 同一条 Hub 回复只能结算一条派发，多派发不串话、不重复入库。
  hubReplyMessageId: integer("hub_reply_message_id"),
  // 一轮多条跟随：成员一轮常先发过程话、用工具、再发结论（Hub
  // 里是多条 agent 消息）。第一条落地只结算等待，派发不关门——
  // hubLastReplyMessageId/lastReplyAt 记已补入的最后一条，同步
  // 持续把同一轮后续消息补进原会话，直到下一派发/真人新消息/
  // 生成失败划界，或静默超过时限，才写 followUpClosedAt 关门。
  // 历史 done 行三列为空，首次同步按此补扫一轮后关门。
  hubLastReplyMessageId: integer("hub_last_reply_message_id"),
  lastReplyAt: integer("last_reply_at", { mode: "timestamp_ms" }),
  followUpClosedAt: integer("follow_up_closed_at", {
    mode: "timestamp_ms",
  }),
  // 派发真正发进 Hub 的时刻（POST 成功）：回复耗时小字据此拆
  // 「派发等待」（用户消息落库→发进 Hub）与「模型生成+同步」。
  sentAt: integer("sent_at", { mode: "timestamp_ms" }),
  // 延迟分步时间戳（2026-12-20 实测派发中位 6.0s/回流 12.5s 后
  // 增量记录，供下轮复测拆段；历史行与没走到的步骤为空，不回填
  // 猜测值）：上下文组装完成、图片上传完成（无图时与组装同刻）、
  // 向 Hub POST 开始、Hub 首条回复的 Hub 侧时间、首条回复入库
  // 空间的时间。sentAt 仍是 POST 成功时刻，duration_ms 语义不变。
  assembledAt: integer("assembled_at", { mode: "timestamp_ms" }),
  uploadDoneAt: integer("upload_done_at", { mode: "timestamp_ms" }),
  postStartedAt: integer("post_started_at", { mode: "timestamp_ms" }),
  firstReplyAt: integer("first_reply_at", { mode: "timestamp_ms" }),
  landedAt: integer("landed_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    uniqueIndex("hub_dispatches_chain_attempt_unique").on(table.chainStepId, table.chainAttempt, table.memberId).where(sql`${table.chainStepId} IS NOT NULL`),
    uniqueIndex("hub_dispatches_reply_unique").on(table.hubChannelId, table.hubReplyMessageId).where(sql`${table.hubReplyMessageId} IS NOT NULL`),
    uniqueIndex("hub_dispatches_active_unique").on(table.userMessageId, table.memberId).where(sql`${table.status} IN ('pending', 'processing')`),
    index("hub_dispatches_status_idx").on(table.status, table.id),
    index("hub_dispatches_session_idx").on(table.sessionId, table.id),
    index("hub_dispatches_message_idx").on(table.userMessageId),
    index("hub_dispatches_channel_idx").on(table.hubChannelId, table.id),
    index("hub_dispatches_member_idx").on(table.memberId, table.id),
    index("hub_dispatches_execution_idx").on(table.executionId),
  ]);

// API 直连派发：一条用户消息叫到已填 Key 的外部座位时，每位座位一
// 行。发送只落行不阻塞；前端等待轮询触发 syncDirect 认领 pending 行
// 并行调用各家 API，谁先回谁先以该成员身份写回会话。failed 带真实
// 失败原因，用户可一键改走总管中转（status 转 relayed，总管队列接
// 手）；processing 超过时限未完成可被重新认领（页面关掉后重开续上）。
export const directDispatches = sqliteTable("direct_dispatches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userMessageId: integer("user_message_id").notNull(),
  sessionId: integer("session_id").notNull(),
  memberId: integer("member_id").notNull(),
  // 当次所选模型快照（座位内选模型 / @模型名覆盖），与消息
  // target_models 一致，回复标注也以它为准。
  modelName: text("model_name").notNull().default(""),
  executionId: integer("execution_id"),
  messageRevision: integer("message_revision").notNull().default(1),
  chainStepId: integer("chain_step_id"),
  chainAttempt: integer("chain_attempt"),
  status: text("status", {
    enum: ["pending", "processing", "done", "failed", "relayed", "cancelled"],
  })
    .notNull()
    .default("pending"),
  error: text("error"),
  attempts: integer("attempts").notNull().default(0),
  // 流式增量：已收到的正文/思考片段与当前阶段，等待行实时渲染；
  // replyMessageId 是流式部分回复消息，完成后原位定稿不重复发。
  partialContent: text("partial_content").notNull().default(""),
  // 工具调用进行中的轨迹 JSON（与 messages.tool_trace 同形状）：
  // 等待行实时显示模型已调了哪几步工具，完成后定稿到回复消息。
  toolTrace: text("tool_trace").notNull().default(""),
  reasoningContent: text("reasoning_content").notNull().default(""),
  stage: text("stage").notNull().default(""),
  replyMessageId: integer("reply_message_id"),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  // 执行租约：认领时写入、执行中心跳续租（流式增量/工具轨迹/
  // 定时心跳）。回收只看租约过期，不再按 startedAt 把合法长
  // 执行（联网工具多轮可超 5 分钟）误判中断而重复调用付费 API。
  // attempts 同时是认领令牌：旧 attempt 的完成/失败不得覆盖
  // cancelled 或新 attempt 的状态。
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("direct_dispatches_status_idx").on(table.status, table.id),
    index("direct_dispatches_message_idx").on(table.userMessageId),
    index("direct_dispatches_session_idx").on(table.sessionId, table.id),
    index("direct_dispatches_member_idx").on(table.memberId, table.id),
    uniqueIndex("direct_dispatches_chain_attempt_unique").on(table.chainStepId, table.chainAttempt, table.memberId).where(sql`${table.chainStepId} IS NOT NULL`),
    index("direct_dispatches_execution_idx").on(table.executionId),
  ]);

// 消息附件：文件本体存 ctx.blobs（blob_key 引用），这里只存元数据。
// 上传时 message_id 为空（输入框里待发送），发送时绑到那条用户消息。
// kind: image 图片 / text 文本类（text_content 是提取的正文，进上下文）
// / file 其他（pdf 等，正文未提取，只带引用）。单文件与总量上限在
// uploadAttachment / sendMessage 里校验。
export const attachments = sqliteTable("attachments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  messageId: integer("message_id"),
  sessionId: integer("session_id"),
  blobKey: text("blob_key").notNull(),
  filename: text("filename").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  kind: text("kind", { enum: ["image", "text", "file"] })
    .notNull()
    .default("file"),
  textContent: text("text_content").notNull().default(""),
  // 来源：generated 生图座位生成 / hub Hub 回复附件 / upload 用户上传 /
  // reference 从画廊克隆的参考图。画廊据此与发送者筛选。
  origin: text("origin").notNull().default(""),
  claimKey: text("claim_key"),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  // 视频首帧海报（JPEG blob 键）：任一端成功解码一帧后回存，
  // 之后所有端打开即见首帧缩略图（Muse 原生效果），不必等
  // 视频本体下载解码。为空表示还没生成过。
  posterBlobKey: text("poster_blob_key"),
  // 音视频降级材料档案（JSON：时长/画幅/音轨/每秒波形）：
  // 外部 API 座位收不到音视频本体，派发时以抽帧+本档案的
  // 文字摘要发送；服务端解析容器或客户端解码回存，空=未生成。
  mediaProfile: text("media_profile").notNull().default(""),
  // 音轨片段 WAV blob 键（客户端解码抽出，16kHz 单声道前
  // 60 秒）：Astra 派发以 input_audio 原生块发送真听配乐；
  // 时长在 mediaProfile.audioClipSeconds。空=还没抽过。
  audioClipBlobKey: text("audio_clip_blob_key"),
  // 计划材料独立持久引用（第三轮审查）：待确认/未结束计划引用
  // 的附件不被维护回收；重试时按此引用克隆同一组原始文件。
  planId: integer("plan_id"),
  planStepId: integer("plan_step_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("attachments_message_id_idx").on(table.messageId),
    index("attachments_session_idx").on(table.sessionId, table.id),
    index("attachments_blob_key_idx").on(table.blobKey),
    index("attachments_claim_key_idx").on(table.claimKey),
    index("attachments_plan_idx").on(table.planId, table.planStepId, table.id),
  ]);

// 视频关键帧（JPEG blob）：客户端播放解码时按时间戳截取回存，
// 派发给外部 API 座位时以图片内容块发送（抽帧降级材料）。
// time_bucket=round(秒/2) 去重，同一位置只存一帧。
export const attachmentKeyframes = sqliteTable("attachment_keyframes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  attachmentId: integer("attachment_id").notNull(),
  timeSeconds: real("time_seconds").notNull(),
  timeBucket: integer("time_bucket").notNull(),
  blobKey: text("blob_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
    uniqueIndex("attachment_keyframes_unique").on(table.attachmentId, table.timeBucket),
    index("attachment_keyframes_attachment_idx").on(table.attachmentId, table.timeSeconds),
  ]);

// 大附件分块上传的临时块（2026-12-21，单文件上限 64MB）：
// >4MB 文件前端 2MB 一块逐块传，块先落这里（base64 文本），
// 最后一块到达时拼装成正式附件后整组删除；上传中断的残留
// 一天后顺手清。不走 blob 临时存储——新写 blob 经 blobRead
// 索引解析回读不可靠（沙箱实证 index 不存在/滞后）。
export const attachmentUploadChunks = sqliteTable("attachment_upload_chunks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  uploadId: text("upload_id").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  dataBase64: text("data_base64").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
    uniqueIndex("attachment_upload_chunks_unique").on(
      table.sessionId,
      table.uploadId,
      table.chunkIndex,
    ),
  ]);

// 全局「圆桌背景」（单行 id=1，类似 CLAUDE.md）：跨会话自动注入
// 每一次组装（置顶背景之前），新会话不用手动搬背景。用户在上下
// 文面板编辑；为空时不注入、不占 token。
export const globalContext = sqliteTable("global_context", {
  id: integer("id").primaryKey(),
  text: text("text").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 结构化滚动摘要的版本历史：每次 saveContextSummary 落一版
// （manager 生成 / manual 手改 / rollback 回滚 / existing 迁移前
// 已有摘要），可查看与回滚到任一版；会话当前摘要仍在 sessions
// 表，版本表只做历史，不改变发送路径。
export const summaryVersions = sqliteTable("summary_versions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  version: integer("version").notNull(),
  summary: text("summary").notNull(),
  upToMessageId: integer("up_to_message_id").notNull(),
  source: text("source").notNull().default("manager"),
  requestId: text("request_id"),
  sourceRevision: integer("source_revision").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    uniqueIndex("summary_versions_session_version_unique").on(table.sessionId, table.version),
  ]);

// 服务端排队发送：等待生成时排的下一条存在服务端（不再只存
// 浏览器本地，换设备/关页面不丢）。pending 等本会话这轮回复齐
// 了由后台同步（syncDirect/syncHub 定时任务）自动发出；sending
// 为认领中防重复；sent 记录发出的消息 id；failed 带真实原因可
// 取消重排。
export const queuedSends = sqliteTable("queued_sends", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  content: text("content").notNull(),
  targetMemberIds: text("target_member_ids").notNull().default("[]"),
  // 接力判定随排队保存：auto 按 @ 位置自动识别（连续 @ 并行、
  // 隔着指令接力），relay/parallel 为用户手动纠正，发出时照此。
  chainMode: text("chain_mode", {
    enum: ["auto", "relay", "parallel"],
  })
    .notNull()
    .default("auto"),
  // 技能选择随排队保存：skillId 为 /skill 手动指定，skillAuto
  // 为是否允许按触发词自动匹配（用户在预览处关掉时为 false）。
  skillId: integer("skill_id"),
  skillAuto: integer("skill_auto", { mode: "boolean" }).notNull().default(true),
  // 排队时带的多引用（JSON 同 messages.quotes_json）：发出时原样
  // 带上，不再像旧版排队把引用丢掉。撤回编辑时也恢复到输入框。
  quotesJson: text("quotes_json").notNull().default(""),
  clientRequestKey: text("client_request_key"),
  requestHash: text("request_hash").notNull().default(""),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  attempts: integer("attempts").notNull().default(0),
  status: text("status", {
    enum: ["pending", "sending", "sent", "cancelled", "failed"],
  })
    .notNull()
    .default("pending"),
  error: text("error"),
  sentMessageId: integer("sent_message_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("queued_sends_session_status_idx").on(table.sessionId, table.status, table.id),
    uniqueIndex("queued_sends_client_request_unique").on(table.sessionId, table.clientRequestKey).where(sql`${table.clientRequestKey} IS NOT NULL`),
    index("queued_sends_status_session_idx").on(table.status, table.sessionId, table.id),
  ]);

// 联网搜索配置（单行 id=1）：web_search 工具的搜索服务 Key
// （Tavily / Brave 任一），指挥台填一次、保存前真实搜索验证，
// AES-GCM legacy 加密只存服务端、永不回显（同座位 Key 方案）。
// 没填时 web_search 明确不可用并提示填 Key，不假装联网；
// fetch_url / current_time / search_session_history 不依赖它。
export const toolConfig = sqliteTable("tool_config", {
  id: integer("id").primaryKey(),
  searchProvider: text("search_provider", {
    enum: ["", "tavily", "brave"],
  })
    .notNull()
    .default(""),
  searchKeyCipher: text("search_key_cipher"),
  searchKeyIv: text("search_key_iv"),
  searchKeyEncKey: text("search_key_enc_key"),
  searchLastOkAt: integer("search_last_ok_at", { mode: "timestamp_ms" }),
  searchLastError: text("search_last_error"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 链式流水线（用户编排、总管不插手）：按 @ 位置解析——连续 @
// （中间只有分隔无指令）同一步并行，@ 之间隔着实质指令按 @
// 顺序接力，箭头语法保留。解析成一条 chain_runs + 每位成员一行
// chain_steps（stepIndex 即组号，同组多行 = 并行成员，组间按序
// 执行）：上一组全部回复全文与图片附件自动作为下一步输入（明确
// 标注出处），每步走现有发送路径（直连/Hub/总管中转与普通 @
// 完全一致）。running 执行中 / done 全部完成 / failed 某步失败
// 停链（可从该步重试、只重试失败成员，不自动跳过）/ cancelled
// 用户停止整条链。currentStep 是当前（或失败的）组号（1 起），
// totalSteps 是组数。
export const chainRuns = sqliteTable("chain_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  status: text("status", {
    enum: ["running", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("running"),
  currentStep: integer("current_step").notNull().default(1),
  totalSteps: integer("total_steps").notNull(),
  originalContent: text("original_content").notNull().default(""),
  sourceQueuedSendId: integer("source_queued_send_id"),
  sourceClientKey: text("source_client_key"),
  planId: integer("plan_id"),
  budgetTokens: integer("budget_tokens"),
  reservedTokens: integer("reserved_tokens").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
    index("chain_runs_session_status_idx").on(table.sessionId, table.status, table.id),
    index("chain_runs_status_idx").on(table.status, table.id),
    uniqueIndex("chain_runs_source_queued_unique").on(table.sourceQueuedSendId).where(sql`${table.sourceQueuedSendId} IS NOT NULL`),
    uniqueIndex("chain_runs_source_client_unique").on(table.sessionId, table.sourceClientKey).where(sql`${table.sourceClientKey} IS NOT NULL`),
  ]);

export const chainSteps = sqliteTable("chain_steps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  chainId: integer("chain_id").notNull(),
  stepIndex: integer("step_index").notNull(),
  memberId: integer("member_id").notNull(),
  instruction: text("instruction").notNull().default(""),
  // @模型名写法钉住的当次模型（空 = 座位当前所选模型）。
  modelOverride: text("model_override").notNull().default(""),
  // dispatching = 已被某个推进原子认领、正在派发（用户消息还没
  // 落库）；其他推进看到 dispatching 直接等，绝不重置回 pending
  // 重派——2026-12-19 重复派发 7 次就是认领后无消息窗口被误判
  // 中断重置。running = 已派发、等回复。
  status: text("status", {
    enum: ["pending", "dispatching", "running", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("pending"),
  // 这一步发出的用户消息与成员回复（重试时 userMessageId 更新为
  // 新一条，旧尝试保留在会话里）。
  userMessageId: integer("user_message_id"),
  replyMessageId: integer("reply_message_id"),
  error: text("error"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
    index("chain_steps_chain_idx").on(table.chainId, table.stepIndex, table.id),
    index("chain_steps_member_status_idx").on(table.memberId, table.status),
    index("chain_steps_user_message_idx").on(table.userMessageId),
  ]);

// Skills 技能包（外部座位共享，Muse 座位自带完整技能不需要）：
// kind=skill 是「做事方法」——名称/描述/触发词（JSON 数组）/
// 结构化指令，发送时按触发词自动匹配或 /skill 手动指定，指令
// 注入外部文本座位的 system（组装快照里可见用了哪个）；
// kind=pipeline 是把一条接力流水线存成的模板（pipelineTemplate
// 为原始 @ 句式），复用时填回输入框由用户改占位再发。内置首批
// （生图提示词/代码审查/深度研究/中文润色/数据分析）由 actions
// 层首次加载时种入一次（app_meta 标记，删掉不会复活），指挥台
// 可增删改、启停。name 唯一（/skill 按名指定不歧义）。
export const skills = sqliteTable("skills", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  triggers: text("triggers").notNull().default("[]"),
  instructions: text("instructions").notNull().default(""),
  kind: text("kind", { enum: ["skill", "pipeline"] })
    .notNull()
    .default("skill"),
  pipelineTemplate: text("pipeline_template").notNull().default(""),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  isBuiltin: integer("is_builtin", { mode: "boolean" }).notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    uniqueIndex("skills_name_unique").on(table.name),
  ]);

// 一次性种入标记等杂项键值（skills_seeded_v1 等）：种过就不再
// 种，用户删掉内置技能不会被自动恢复。
export const appMeta = sqliteTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
});

// 自主讨论（主持人制）：Wang 选成员/话题/轮数后，总管主持——
// 开场界定问题、拆子问题、按特长分配视角角色并给出第一轮聚焦
// 问题；第一轮并行独立发言，第二轮起轮流针对聚焦问题与彼此
// 发言反驳补充；每轮结束主持人短评共识/分歧并判定继续、提前
// 收尾（观点趋同/重复，省成本）或建议加一轮（awaiting_extension
// 等 Wang 确认，绝不自动多烧）；终局总管结构化总结（只引用
// 发言原文标出处，不加新观点）后成员逐个表态投票。成本护栏：
// 开始前预估、token 上限与时长上限任一触顶自动转总结、实时
// 用量（真实 usage 优先，无 usage 的座位按文本估算并如实标注）。
// Wang 可随时插话转向（steerNotes 注入下一轮）、提前结束并
// 总结、延长一轮、直接停止。每一步都走现有发送路径（直连/
// Hub/总管中转与普通 @ 一致），推进由回复落地与定时同步驱动。
export const discussionRuns = sqliteTable("discussion_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  topic: text("topic").notNull(),
  status: text("status", {
    enum: ["running", "awaiting_extension", "done", "cancelled", "failed"],
  })
    .notNull()
    .default("running"),
  phase: text("phase", {
    enum: ["opening", "round", "interlude", "summary", "vote", "done"],
  })
    .notNull()
    .default("opening"),
  currentRound: integer("current_round").notNull().default(0),
  totalRounds: integer("total_rounds").notNull().default(3),
  memberIds: text("member_ids").notNull().default("[]"),
  // JSON { memberId: 视角角色 }，开场时按成员特长分配。
  roles: text("roles").notNull().default("{}"),
  hostMemberId: integer("host_member_id"),
  focusQuestion: text("focus_question").notNull().default(""),
  steerNotes: text("steer_notes").notNull().default("[]"),
  endReason: text("end_reason").notNull().default(""),
  tokenBudget: integer("token_budget").notNull().default(300000),
  tokensUsed: integer("tokens_used").notNull().default(0),
  reservedTokens: integer("reserved_tokens").notNull().default(0),
  budgetStatus: text("budget_status", { enum: ["ok", "paused", "exceeded"] }).notNull().default("ok"),
  // 预算暂停发生在哪个阶段（第四轮审查）：总结/投票预留不足后
  // 不重复认领同一回合，等追加预算或按已有票数结束。
  budgetPausedPhase: text("budget_paused_phase").notNull().default(""),
  tokensEstimated: integer("tokens_estimated", { mode: "boolean" })
    .notNull()
    .default(false),
  estimatedTokens: integer("estimated_tokens").notNull().default(0),
  deadlineAt: integer("deadline_at", { mode: "timestamp_ms" }),
  summaryMessageId: integer("summary_message_id"),
  // 上下文范围（第二轮审查 03）：topic=只带话题+用户选定材料+
  // 本场发言（默认），full=用户逐次明确选择完整会话。实际范围
  // 随运行记录保存，派发不再强制 full。
  contextScope: text("context_scope", { enum: ["topic", "full"] }).notNull().default("topic"),
  materialMessageIds: text("material_message_ids").notNull().default("[]"),
  topicMessageId: integer("topic_message_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("discussion_runs_session_idx").on(table.sessionId, table.id),
    index("discussion_runs_status_idx").on(table.status, table.id),
    index("discussion_runs_host_idx").on(table.hostMemberId),
  ]);

export const discussionTurns = sqliteTable("discussion_turns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  discussionId: integer("discussion_id").notNull(),
  kind: text("kind", {
    enum: ["opening", "speech", "interlude", "summary", "vote"],
  }).notNull(),
  round: integer("round").notNull().default(0),
  memberId: integer("member_id").notNull(),
  role: text("role").notNull().default(""),
  status: text("status", {
    enum: [
      "pending",
      "dispatching",
      "running",
      "done",
      "failed",
      "cancelled",
      "skipped",
    ],
  })
    .notNull()
    .default("pending"),
  userMessageId: integer("user_message_id"),
  replyMessageId: integer("reply_message_id"),
  vote: text("vote").notNull().default(""),
  error: text("error"),
  attempts: integer("attempts").notNull().default(0),
  // 本回合预算预留（审查 04）：派发前按回合保存，完成/失败/
  // 取消时只结算一次（budgetSettled CAS），预留从运行总额释放。
  reservedTokens: integer("reserved_tokens").notNull().default(0),
  budgetSettled: integer("budget_settled", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("discussion_turns_discussion_idx").on(table.discussionId, table.id),
    index("discussion_turns_member_idx").on(table.memberId, table.id),
  ]);

// 付费生图幂等账本（2026-12-19 Wang 后台发现 gemini-nano-banana-3
// 多次 $0.09 调用）：沙箱真实验证 + 生产 post_submit 各生成一次
// 重复计费的根源是原地重生没有任何防重。claim_key =
// 成员+模型+锚点消息+prompt 哈希+意图键（界面每次点击生成新
// 意图键=用户明确再生成一次；不带意图键的 agent/post_submit
// 调用用确定性键，重复执行同一重生只许一次真实付费调用）。
// 成功结果图片存 blob 供重复调用直接复用；明确未计费的失败
// （429/请求未发出）释放 claim 可重试；结果未知的歧义失败
// （超时/5xx/无图）保留 claim 挡住同键自动重调，防二次计费。
export const imageGenerationClaims = sqliteTable("image_generation_claims", {
  claimKey: text("claim_key").primaryKey(),
  anchorMessageId: integer("anchor_message_id").notNull(),
  memberId: integer("member_id").notNull(),
  modelName: text("model_name").notNull().default(""),
  promptHash: text("prompt_hash").notNull().default(""),
  promptChars: integer("prompt_chars").notNull().default(0),
  intent: text("intent").notNull().default(""),
  status: text("status", {
    enum: ["claimed", "succeeded", "failed"],
  })
    .notNull()
    .default("claimed"),
  resultBlobKey: text("result_blob_key"),
  resultFilename: text("result_filename").notNull().default(""),
  resultMimeType: text("result_mime_type").notNull().default(""),
  resultContent: text("result_content").notNull().default(""),
  resultUsage: text("result_usage").notNull().default(""),
  error: text("error").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("image_generation_claims_anchor_idx").on(table.anchorMessageId, table.memberId),
    index("image_generation_claims_member_idx").on(table.memberId, table.updatedAt),
    index("image_generation_claims_result_blob_idx").on(table.resultBlobKey),
  ]);

// 生图原地重生后台队列（2026-12-20 Wang 截图：msg296 生产重生
// 撞上 daemon 30 秒墙钟预算、付了费图却没换上）：重生请求先落行
// 立即返回，后台认领执行（lease 防重），每分钟定时 syncDirect
// 兜底续跑，关页面/提交后 post_submit 都不把生成堵在单次请求里。
// 付费调用仍走 image_generation_claims 幂等账本，同意图只调一次。
export const imageRegenJobs = sqliteTable("image_regen_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  messageId: integer("message_id").notNull(),
  intent: text("intent").notNull().default(""),
  onlyIfNotRegenerated: integer("only_if_not_regenerated", {
    mode: "boolean",
  })
    .notNull()
    .default(false),
  status: text("status", {
    enum: ["pending", "processing", "done", "failed"],
  })
    .notNull()
    .default("pending"),
  error: text("error").notNull().default(""),
  attempts: integer("attempts").notNull().default(0),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    index("image_regen_jobs_status_idx").on(table.status, table.leaseExpiresAt),
    uniqueIndex("image_regen_jobs_active_idx").on(table.messageId, table.intent).where(sql`${table.status} IN ('pending', 'processing')`),
  ]);

// 成员×会话上下文账本（影子模式，2026-12-19 Wang 批准：借
// LangGraph thread / Letta 三层记忆 / OpenAI session compaction
// 的模式，不引框架）。现有实现已有会话级摘要+版本、置顶、
// 全局背景、Hub 水位（app_meta）与频道映射、模型窗口登记、
// 发送快照；缺的是每成员每会话一条账本：水位、专属摘要副本、
// 窗口预算、档位、最近派发快照哈希与影子对比结果。影子期
// 只记录不生效：组装仍走旧路径，账本派生的预期选段与实际
// 组装逐项对比记 diff，diff 清零且样本足够后才谈切换。
export const memberSessionContext = sqliteTable("member_session_context", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  memberId: integer("member_id").notNull(),
  sessionId: integer("session_id").notNull(),
  mode: text("mode", { enum: ["shadow", "live"] })
    .notNull()
    .default("shadow"),
  watermarkMessageId: integer("watermark_message_id"),
  summaryText: text("summary_text").notNull().default(""),
  summaryUpToMessageId: integer("summary_up_to_message_id"),
  summaryVersion: integer("summary_version").notNull().default(0),
  windowTokens: integer("window_tokens"),
  budgetTokens: integer("budget_tokens"),
  tier: integer("tier").notNull().default(0),
  route: text("route").notNull().default(""),
  channelId: integer("channel_id"),
  lastDispatchMessageId: integer("last_dispatch_message_id"),
  lastAssemblyHash: text("last_assembly_hash").notNull().default(""),
  lastAssemblyChars: integer("last_assembly_chars").notNull().default(0),
  lastEstimatedTokens: integer("last_estimated_tokens").notNull().default(0),
  dispatchCount: integer("dispatch_count").notNull().default(0),
  shadowCheckCount: integer("shadow_check_count").notNull().default(0),
  shadowDiffCount: integer("shadow_diff_count").notNull().default(0),
  lastShadowDiff: text("last_shadow_diff").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
}, (table) => [
    uniqueIndex("member_session_context_member_session_idx").on(table.memberId, table.sessionId),
  ]);

// 每次派发的上下文快照对账行：组装哈希/字数/估算/窗口预算/
// 档位/水位前后/实际带入的消息 id 集合 + 影子对比结论。
// (user_message_id, member_id, assembly_hash) 唯一，同一组装
// 重复记录只落一行。
export const contextDispatchSnapshots = sqliteTable(
  "context_dispatch_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    memberId: integer("member_id").notNull(),
    sessionId: integer("session_id").notNull(),
    userMessageId: integer("user_message_id").notNull(),
    route: text("route").notNull().default(""),
    modelName: text("model_name").notNull().default(""),
    assemblyHash: text("assembly_hash").notNull().default(""),
    assemblyChars: integer("assembly_chars").notNull().default(0),
    estimatedTokens: integer("estimated_tokens").notNull().default(0),
    windowTokens: integer("window_tokens"),
    budgetTokens: integer("budget_tokens"),
    tier: integer("tier").notNull().default(0),
    watermarkBefore: integer("watermark_before"),
    watermarkAfter: integer("watermark_after"),
    summaryUpToMessageId: integer("summary_up_to_message_id"),
    contextMessageIds: text("context_message_ids").notNull().default("[]"),
    shadowMatch: integer("shadow_match", { mode: "boolean" })
      .notNull()
      .default(true),
    shadowDiff: text("shadow_diff").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("context_dispatch_snapshots_unique_idx").on(table.userMessageId, table.memberId, table.assemblyHash),
    index("context_dispatch_snapshots_member_session_idx").on(table.memberId, table.sessionId, table.id),
    index("context_dispatch_snapshots_session_idx").on(table.sessionId, table.id),
  ],
);


// 统一执行记录：一条用户消息的某个修订、某位成员、某次尝试。
// 停止/编辑/重试都落明确终态，迟到回复只能绑定仍活动的执行，
// 不能覆盖新问题或把已取消状态改回 replied。任务时间线与成本
// 预留也复用这张表，避免再造一套孤立状态。
export const messageExecutions = sqliteTable("message_executions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userMessageId: integer("user_message_id").notNull(),
  sessionId: integer("session_id").notNull(),
  memberId: integer("member_id").notNull(),
  revision: integer("revision").notNull().default(1),
  attempt: integer("attempt").notNull().default(1),
  route: text("route").notNull().default("pending"),
  status: text("status", { enum: ["pending", "processing", "replied", "failed", "cancelled", "superseded"] }).notNull().default("pending"),
  sourceKey: text("source_key"),
  replyMessageId: integer("reply_message_id"),
  error: text("error"),
  toolsEnabled: integer("tools_enabled", { mode: "boolean" }).notNull().default(false),
  estimatedInputTokens: integer("estimated_input_tokens").notNull().default(0),
  reservedTokens: integer("reserved_tokens").notNull().default(0),
  actualInputTokens: integer("actual_input_tokens"),
  actualOutputTokens: integer("actual_output_tokens"),
  actualTotalTokens: integer("actual_total_tokens"),
  // 无真实 usage 时按预留估算结算并如实标记（第三轮审查）。
  usageEstimated: integer("usage_estimated", { mode: "boolean" }).notNull().default(false),
  // 原地重新生图独立消耗记录（第四轮审查）：每次实际付费生成
  // 一条执行记录，imageCount 单列次数；无可比 usage 时
  // actualTotalTokens 为空并标估算，不报零成本。
  imageCount: integer("image_count").notNull().default(0),
  // 计划记账只入一次（第五轮审查）：settle/推进/生图三条路径都
  // 先 CAS 认领 plan_counted_at，认领到的才累加 plan actualTokens。
  planCountedAt: integer("plan_counted_at", { mode: "timestamp_ms" }),
  planId: integer("plan_id"),
  planStepId: integer("plan_step_id"),
  chainStepId: integer("chain_step_id"),
  discussionTurnId: integer("discussion_turn_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  settledAt: integer("settled_at", { mode: "timestamp_ms" }),
}, (table) => [
  uniqueIndex("message_executions_source_key_unique").on(table.sourceKey).where(sql`${table.sourceKey} IS NOT NULL`),
  uniqueIndex("message_executions_attempt_unique").on(table.userMessageId, table.memberId, table.revision, table.attempt),
  index("message_executions_message_idx").on(table.userMessageId, table.memberId, table.id),
  index("message_executions_session_status_idx").on(table.sessionId, table.status, table.id),
  index("message_executions_member_status_idx").on(table.memberId, table.status, table.id),
]);

export const approvalDecisionEvents = sqliteTable("approval_decision_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  approvalId: integer("approval_id").notNull(),
  decisionId: text("decision_id").notNull(),
  decision: text("decision", { enum: ["approved", "rejected"] }).notNull(),
  note: text("note").notNull().default(""),
  syncStatus: text("sync_status", { enum: ["none", "pending", "synced", "failed", "unknown"] }).notNull().default("pending"),
  syncError: text("sync_error"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("approval_decision_events_decision_unique").on(table.decisionId),
  uniqueIndex("approval_decision_events_approval_unique").on(table.approvalId),
  index("approval_decision_events_sync_idx").on(table.syncStatus, table.id),
]);

// blob 延迟回收：删会话/清空先在同一 DB batch 里登记，再删引用；
// 提交后逐个核查附件与生图账本，仍被引用就保留。故障时 DB 回滚，
// 不会出现消息还在、附件字节先没了。
export const blobGcQueue = sqliteTable("blob_gc_queue", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  blobKey: text("blob_key").notNull(),
  reason: text("reason").notNull().default(""),
  status: text("status", { enum: ["pending", "done", "retained", "failed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  // 失败退避（审查 12）：下次可处理时间，旧失败项不堵新批次。
  nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("blob_gc_queue_active_unique").on(table.blobKey).where(sql`${table.status} IN ('pending', 'failed')`),
  index("blob_gc_queue_status_idx").on(table.status, table.id),
]);

// Codex 式计划模式：先生成可编辑计划，用户确认后才按步骤执行。
// 计划本身不调用模型；步骤可来自接力解析、讨论或用户手动拆分。
export const planRuns = sqliteTable("plan_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  title: text("title").notNull().default("执行计划"),
  goal: text("goal").notNull().default(""),
  status: text("status", { enum: ["draft", "awaiting_confirmation", "running", "paused", "done", "failed", "cancelled"] }).notNull().default("draft"),
  sourceContent: text("source_content").notNull().default(""),
  budgetTokens: integer("budget_tokens"),
  reservedTokens: integer("reserved_tokens").notNull().default(0),
  actualTokens: integer("actual_tokens").notNull().default(0),
  chainId: integer("chain_id"),
  discussionId: integer("discussion_id"),
  // 暂停原因（审查 07）：manual/budget/step_failed/config_changed/
  // member_unavailable/unknown_result，界面据此给对应操作。
  pauseReason: text("pause_reason").notNull().default(""),
  // 配置版本（审查 06）：预览/编辑/执行共用同一份步骤数据，
  // 每次编辑递增，执行按确认版本快照派发。
  configVersion: integer("config_version").notNull().default(1),
  // 带附件/引用生成计划（审查 01）：材料绑定待确认计划，
  // 确认后第一步携带，确认前不派发。
  attachmentIds: text("attachment_ids").notNull().default("[]"),
  quotesJson: text("quotes_json").notNull().default(""),
  chainMode: text("chain_mode", { enum: ["auto", "relay", "parallel"] }).notNull().default("auto"),
  contextScope: text("context_scope").notNull().default(""),
  skillId: integer("skill_id"),
  skillAuto: integer("skill_auto", { mode: "boolean" }).notNull().default(true),
  actualEstimated: integer("actual_estimated", { mode: "boolean" }).notNull().default(false),
  // 记账账本基线（第六轮审查）：actualTokens = 基线 + 全部终态
  // 执行明细按统一公式重算，基线在 0043 迁移时按当时实际值与
  // 明细差额落定，之后对账可重复执行、中断可自愈，不再靠增量
  // 累加（写标记与累加之间中断会漏记）。
  accountingBaselineTokens: integer("accounting_baseline_tokens").notNull().default(0),
  // 自动检查点创建失败留痕（第三轮审查）：界面可补建，不静默吞错。
  checkpointError: text("checkpoint_error").notNull().default(""),
  // 保存中状态（第四轮审查）：编辑保存先认领 saving 租约、步骤
  // 与材料写完才发布新 configVersion；saving 期间确认被拦截，
  // 不会确认到主表新、步骤旧的混合版本。
  savingToken: text("saving_token"),
  savingLeaseExpiresAt: integer("saving_lease_expires_at", { mode: "timestamp_ms" }),
  // 保存认领时的原状态（第五轮审查）：发布必须同时匹配原状态+
  // 版本+保存标记；取消会清标记，旧保存发布不覆盖取消决定。
  savingFromStatus: text("saving_from_status").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("plan_runs_session_status_idx").on(table.sessionId, table.status, table.id),
]);

export const planSteps = sqliteTable("plan_steps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  planId: integer("plan_id").notNull(),
  stepIndex: integer("step_index").notNull(),
  title: text("title").notNull().default(""),
  instruction: text("instruction").notNull().default(""),
  memberIds: text("member_ids").notNull().default("[]"),
  toolsEnabled: integer("tools_enabled", { mode: "boolean" }).notNull().default(false),
  expectedOutput: text("expected_output").notNull().default(""),
  estimatedTokens: integer("estimated_tokens").notNull().default(0),
  status: text("status", { enum: ["draft", "pending", "running", "done", "failed", "cancelled", "skipped"] }).notNull().default("draft"),
  userMessageId: integer("user_message_id"),
  replyMessageId: integer("reply_message_id"),
  error: text("error"),
  // 确认版本快照（审查 06）：模型/技能/上下文范围/材料随步骤
  // 保存，执行不再读会话当前设置。
  modelSelections: text("model_selections").notNull().default("{}"),
  skillId: integer("skill_id"),
  skillAuto: integer("skill_auto", { mode: "boolean" }).notNull().default(true),
  contextScope: text("context_scope").notNull().default(""),
  attachmentIds: text("attachment_ids").notNull().default("[]"),
  quotesJson: text("quotes_json").notNull().default(""),
  // 全部产出（审查 08）：多成员回复 id 按落地顺序累积，下一步
  // 全部移交；failedMemberIds 记录未回复成员，重试只补他们。
  replyMessageIds: text("reply_message_ids").notNull().default("[]"),
  failedMemberIds: text("failed_member_ids").notNull().default("[]"),
  // 改输入后旧成果处置（第五轮审查）：'' 未选 / reuse 保留旧成果
  // 只补未完成 / rerun 按新指令重跑全部，随配置版本一起保存。
  outputMode: text("output_mode").notNull().default(""),
  // 允许贡献成果的成功执行名单（第六轮审查）：整步重跑清空、
  // 只补失败成员保留成功者。只有名单内（或当前尝试）执行的
  // 后续消息/附件能更新成果清单、检查点与下游材料；旧执行
  // 迟到的附件只留在聊天里，不让成员被误判已完成而跳过。
  reusableExecutionIds: text("reusable_execution_ids").notNull().default("[]"),
  // 中断恢复（审查 09）：尝试编号+稳定请求键+认领有效期。
  attempt: integer("attempt").notNull().default(0),
  // 历史归档行（第四轮审查）：0040 把重复步骤改负序号 cancelled
  // 保留追溯，与编辑中的临时负序号分开标记；所有执行流程只读
  // archivedAt 为空的有效步骤，归档行永不派发/确认/重试。
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  requestKey: text("request_key"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("plan_steps_plan_idx").on(table.planId, table.stepIndex, table.id),
  uniqueIndex("plan_steps_plan_step_unique").on(table.planId, table.stepIndex).where(sql`${table.stepIndex} > 0`),
]);

// 检查点：记录被采纳结论/摘要版本/分支点/图片版本。回滚只恢复
// 本地文本与摘要指针；已发出的外部操作和已产生费用明确不回滚。
export const checkpoints = sqliteTable("checkpoints", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  title: text("title").notNull().default("检查点"),
  note: text("note").notNull().default(""),
  messageId: integer("message_id"),
  summaryVersion: integer("summary_version"),
  summaryText: text("summary_text").notNull().default(""),
  summaryUpToMessageId: integer("summary_up_to_message_id"),
  planId: integer("plan_id"),
  chainId: integer("chain_id"),
  evidenceMessageIds: text("evidence_message_ids").notNull().default("[]"),
  // summary=可恢复摘要 / bookmark=成果书签（审查 10），界面分开标。
  kind: text("kind", { enum: ["summary", "bookmark"] }).notNull().default("summary"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("checkpoints_session_idx").on(table.sessionId, table.id),
]);

// AGENTS 式配置版本库（2026-12-21 Wang 要求完整一套）：仅 API
// 座位（Muse 成员有自己的运行文件，不走这里）。每位成员
// IDENTITY/SOUL/AGENTS/MEMORY 各一份，USER 与全局 AGENTS 全局
// 一份（scope=global、member_id=0）。只存用户保存过的版本；
// 初始种子模板由 actions 层按成员/名单确定性生成记为 v0，
// 第一次保存落 v1，回滚到任一旧版（含 v0 种子）都生成新版本，
// 历史永不删除。注入顺序固定 IDENTITY→SOUL→USER→AGENTS
// （全局→成员）→MEMORY→任务。
export const agentsConfigVersions = sqliteTable("agents_config_versions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scope: text("scope", { enum: ["global", "member"] }).notNull(),
  memberId: integer("member_id").notNull().default(0),
  kind: text("kind", { enum: ["identity", "soul", "user", "agents", "memory"] }).notNull(),
  version: integer("version").notNull(),
  content: text("content").notNull().default(""),
  source: text("source", { enum: ["save", "rollback", "restore_seed", "append", "detailed_seed", "lite_seed"] }).notNull().default("save"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  uniqueIndex("agents_config_versions_unique").on(table.scope, table.memberId, table.kind, table.version),
  index("agents_config_versions_lookup_idx").on(table.scope, table.memberId, table.kind, table.version),
]);
