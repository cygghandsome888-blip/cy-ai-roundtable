// Skills 技能包的纯逻辑层：内置首批技能、触发词匹配、注入文本。
// 技能是给外部文本座位挂的「做事方法」（结构化指令），发送时按
// 触发词/意图自动匹配或 /skill 手动指定，指令进 system 组装并
// 存进发送快照（预览可见用了哪个）。Muse 座位自带完整技能、
// 生图座位不吃 system 指令，都不加载。这一层不碰数据库，沙箱
// 可直接验证匹配；增删改与种入在 actions.ts。

export type SkillKind = "skill" | "pipeline";

export type SkillDef = {
name: string;
description: string;
triggers: string[];
instructions: string;
};

// 内置首批（指挥台可改可删，删掉不会复活）。触发词刻意写具体
// 短语而不是单个宽泛词，避免「数据」「代码」这类词误触发；
// 技能名本身出现在消息里也算强匹配（见 matchSkill）。
// 内置首批（指挥台可改可删，删掉不会复活）。2026-12-21 精简版：
// 触发词只用明确意图短语（裸「提示词/prompt/润色/调研」会误触发，
// 如「优化智能体提示词」不该加载生图技能）；指令只写该技能独有的
// 方法，常驻规矩在全局 AGENTS。技能名本身出现在消息里也算强
// 匹配（见 matchSkill）。已有空间的内置技能由 applyLiteAgentsConfig
// 同步更新（只更新仍是旧版内置内容的，Wang 改过的不覆盖）。
export const BUILTIN_SKILLS: SkillDef[] = [
{
name: "生图提示词",
description: "把画面想法写成一版独立可用的生图提示词（最终提示词代码块）",
triggers: ["写生图提示词", "生成绘图提示词", "写出图描述"],
instructions:
"只写一版独立可用的画面描述，按用户要求确定语言。用“最终提示词”作标题，正文单独放进代码块。写清主体、环境、构图、光线、指定文字。若有参考图，逐张写用途、保留项和改动。仅在要求时加多版本、译文或参数。",
},
{
name: "代码审查",
description: "按影响排序审查代码：位置、触发条件、后果与最小修复",
triggers: ["代码审查", "审查代码", "找 bug", "找bug", "code review"],
instructions:
"先报最影响用户的问题。每条写位置、触发条件、后果和最小修复。区分源码推断与实际验证，说明没覆盖的范围。没发现问题就直说。用户只要审查时不改代码。",
},
{
name: "深度研究",
description: "核对主张与来源：原始资料、日期、冲突口径与未解决部分",
triggers: ["深度研究", "核查来源", "多方求证"],
instructions:
"先明确要核对的主张。能查时优先看原始资料，把来源和日期放在对应判断旁。冲突时核查定义、版本和时间，说明仍未解决的部分。无法查证时限定结论范围。",
},
{
name: "中文润色",
description: "直接交中文改稿，保留专名、数字、引文与不确定性",
triggers: ["中文润色", "润色这段", "改成自然中文"],
instructions:
"按受众和用途直接给改稿。保留专名、数字、引文、因果和不确定性。原文存在影响含义的歧义时单独标明。只在用户要求时解释改动。",
},
{
name: "数据分析",
description: "口径先行的数据分析：范围、单位、分母与可复算公式",
triggers: ["数据分析", "分析这组数据", "核对增长率"],
instructions:
"先核对时间范围、单位和分母。列出影响结论的缺失或异常值。给核心结果和可复算的公式，区分观察与解释。只有比较多个条目时才用表格。",
},
];

// 旧版内置技能（精简前）：仅供 applyLiteAgentsConfig 识别「仍是
// 旧版内置内容、可安全更新」的存量行，不再种入、不参与匹配。
export const LEGACY_BUILTIN_SKILLS_V1: SkillDef[] = [
{
name: "生图提示词",
description: "把画面想法写成可直接喂给生图座位的详细提示词（中英双版）",
triggers: [
"提示词",
"生图描述",
"画面描述",
"prompt",
"写个图",
"出图描述",
"图片描述",
],
instructions: [
"你正在使用「生图提示词」技能：把用户的画面想法写成能直接喂给生图模型的高质量提示词。",
// 生产存量行是补齐「中文版/英文版/负面提示词」措辞前的种子原文，
// 按实际存量识别才不会误判为 Wang 编辑。
"输出结构：先用一句话复述你理解的画面核心；然后给出与各一版，放在代码块里方便复制；最后附（不想出现的元素）和一句参数建议（如画幅比例、风格强度），没有把握就不写参数。",
"提示词内部按这个顺序组织：主体（谁/什么、姿态、表情、服装材质）→ 场景与环境 → 构图与镜头（景别、视角、焦段感）→ 光线与色彩 → 风格与媒介（如写实摄影、水彩、国风插画）→ 细节与质量词。把抽象词（好看、唯美）翻译成具体的视觉元素，不要堆砌空洞的形容词。",
"用户只给了主题没给细节时，主动补齐合理的视觉细节并说明这是你的发挥，用户可改；用户给了明确约束（风格、构图、必须出现的元素）时严格遵守，不要擅自更换。",
"如果这一步之后有成员按你的提示词出图，英文版要完整自包含（不依赖上下文指代），中文版供用户检查理解是否对齐。",
].join("\n"),
},
{
name: "代码审查",
description: "按严重程度审查代码：bug、安全、性能、可维护性，带修复写法",
triggers: [
"代码审查",
"审查代码",
"code review",
"review代码",
"review 代码",
"找bug",
"找 bug",
"代码有什么问题",
"看看这段代码",
],
instructions: [
"你正在使用「代码审查」技能：像资深工程师做 code review 一样审查用户给的代码或方案。",
"顺序：先给总体判断（一句话：能不能上、最担心什么）；再按严重程度从高到低列问题——正确性 bug 与安全问题优先，其次性能与资源问题，最后可维护性与风格。每个问题写清：位置（函数/行号，没有行号就引用原代码片段定位，不要编造行号）、影响（什么输入/场景下会出什么事）、修复写法（给可直接替换的代码片段）。",
"只报真问题：不确定的标「疑似」并说明需要什么信息确认；不要把个人风格偏好当 bug 报。代码没问题的地方不用逐行夸，简要肯定关键设计即可。",
"如果代码不完整（缺上下文、缺依赖定义），先说明审查范围受限，再就可见部分审查，不要假设看不见的代码长什么样。",
"结尾给一个简短清单：必须改 / 建议改 / 可忽略，方便用户照着处理。",
].join("\n"),
},
{
name: "深度研究",
description: "结构化调研：拆问题、查证、区分事实与推断、标注来源与不确定性",
triggers: [
"深度研究",
"调研",
"研究一下",
"查证",
"深入分析",
"对比研究",
"帮我查",
"查一下最新",
],
instructions: [
"你正在使用「深度研究」技能：对用户的问题做结构化调研，而不是凭记忆随口答。",
"流程：先把问题拆成 2-5 个子问题；开启了工具时先用 web_search 查最新资料、摘要不够用 fetch_url 读原文，涉及日期先 current_time；没开工具或查不到时，如实说明哪些结论没能联网查证、基于已有知识，提醒用户打开输入框「联网」可查最新。",
"输出结构：结论先行（直接回答用户最关心的）→ 证据与依据（关键事实逐条标来源链接）→ 分歧与不同说法（有争议就并列呈现，不强行统一）→ 不确定性（哪些是推断、哪些数据可能已过期）。",
"严格区分事实、引用观点与你自己的推断；数字、价格、版本、日期这类易变信息必须有来源或明确标注未查证，不要编造链接与数据。",
"深度优先于篇幅：宁可把关键子问题查透，也不要每个都浅尝辄止；结尾给出「如果要继续深挖，下一步查什么」。",
].join("\n"),
},
{
name: "中文润色",
description: "润色中文文案：保原意、改通顺、给改动说明，可选正式/口语风格",
triggers: [
"润色",
"改写",
"通顺",
"文案优化",
"帮我改这段",
"改一下这段",
"措辞",
],
instructions: [
"你正在使用「中文润色」技能：把用户的中文文本改得更通顺、准确、有分寸。",
"铁律：保原意——不增删事实、不改变立场与语气强度；发现原文有歧义或事实可疑处，单独指出让用户确认，不要悄悄改掉。",
"输出：先给全文（可直接复制使用）；再用简短条目说明主要改动（改了什么、为什么），小改动合并说明，不要逐字汇报。用户指定了风格（正式公文/口语自然/营销文案/学术）就按该风格；没指定时保持原文语体，只修病句、赘词、逻辑衔接与标点。",
"原文较长时保持段落结构对应，方便用户对照；专有名词、数字、引用原话不动。",
"如果原文已经很好，就直说并只给一两处可选优化，不要为了改而改。",
].join("\n"),
},
{
name: "数据分析",
description: "分析数据：口径先行、计算可复核、表格呈现、洞察与局限分开写",
triggers: [
"数据分析",
"分析数据",
"统计一下",
"数据趋势",
"分析这组数据",
"算一下占比",
"增长率",
],
instructions: [
"你正在使用「数据分析」技能：对用户给的数据做可复核的分析。",
"先交代口径：数据范围、样本量、指标定义、缺失/异常值怎么处理；口径不清时先声明你的假设再算，不要默默选一个口径。",
"计算要准：开启了工具时用 calculator 工具算关键数字（占比、增长率、均值等），不要心算大数；没开工具就把算式写出来让用户能复核。结果用表格呈现（Markdown 表格），关键数字加粗。",
"把「数据说了什么」和「我推断什么」分开写：先描述事实（趋势、对比、异常点），再给洞察与可能解释，并标注推断的把握程度；相关不等于因果，样本小就明说结论不稳。",
"结尾给可执行建议（如果用户的问题需要）与下一步可补充的数据，不要用空话凑篇幅。",
].join("\n"),
},
];

export function parseSkillTriggers(raw: string): string[] {
try {
const parsed: unknown = JSON.parse(raw);
if (!Array.isArray(parsed)) return [];
return parsed
.filter((entry): entry is string => typeof entry === "string")
.map((entry) => entry.trim())
.filter(Boolean)
.slice(0, 24);
} catch {
return [];
}
}

export type MatchableSkill = {
id: number;
name: string;
triggers: string[];
enabled: boolean;
kind: SkillKind;
sortOrder: number;
};

// 按触发词匹配技能：技能名出现在消息里算强匹配（用户点名），
// 触发词命中按词长计分（越具体的短语权重越高），总分最高者
// 胜；同分按 sortOrder。没有命中返回 null——不硬套技能。
// 与前端 matchSkillPreview 同规则，改一处改两处。
export function matchSkill<T extends MatchableSkill>(
skills: T[],
text: string,
): T | null {
const haystack = text.toLowerCase();
if (!haystack.trim()) return null;
let best: T | null = null;
let bestScore = 0;
for (const skill of skills) {
if (!skill.enabled || skill.kind!== "skill") continue;
let score = 0;
if (skill.name && haystack.includes(skill.name.toLowerCase())) {
score += 100;
}
for (const trigger of skill.triggers) {
const needle = trigger.trim().toLowerCase();
if (needle && haystack.includes(needle)) {
score += needle.length * 2;
}
}
if (
score > bestScore ||
(score === bestScore && score > 0 && best!== null && skill.sortOrder < best.sortOrder)
) {
best = skill;
bestScore = score;
}
}
return bestScore > 0? best: null;
}

// 注入 system 的技能块：标明技能名与「按此方法做」，指令全文
// 原样。组装快照与发送预览里都能看到这一块，不黑箱。
export function skillSystemText(skill: {
name: string;
instructions: string;
}): string {
return `「技能包：${skill.name}（本次已加载，请按下面的方法完成这次任务；与用户当前问题冲突时以用户问题为准）」\n${skill.instructions.trim()}`;
}
