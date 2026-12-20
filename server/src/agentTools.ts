// Codex 式工具调用（agent loop）的纯逻辑层：工具注册表、tool_calls
// 解析、循环驱动、结果格式化。真实执行（联网搜索 / 读网页 / 查会话
// 历史）在 actions.ts 里注入，模型调用也由调用方注入——这一层不碰
// 网络与数据库，沙箱里可用模拟的 tool_calls 完整验证循环与降级，
// 不烧任何余额。以后接 MCP / 插件时往注册表里加条目即可，循环
// 与轨迹结构不用改。本轮只注册只读安全工具：联网搜索、读网页、
// 当前时间、查本会话旧消息；代码执行 / 文件写 / 发消息一律不做。

export type ToolStep = {
step: number;
tool: string;
argsSummary: string;
resultSummary: string;
durationMs: number;
ok: boolean;
};

export type ToolCallRequest = {
id: string;
name: string;
args: Record<string, unknown>;
argsRaw: string;
};

export type UsageInfo = {
inputTokens: number | null;
outputTokens: number | null;
totalTokens: number | null;
};

// 一轮模型调用的归一化结果：正文 / 思考 / 真实 usage / 模型决定
// 调用的工具（空数组 = 模型给出最终答复）。
export type ModelTurn = {
content: string;
reasoning: string;
usage: UsageInfo | null;
toolCalls: ToolCallRequest[];
};

// 工具定义（OpenAI function calling 格式，DeepSeek / GLM / OpenAI /
// Gemini 中转通道通用）。注册表是唯一来源：请求里带的 tools、
// 系统提示里的工具说明、轨迹里的工具名都从这里来。
export const TOOL_REGISTRY: {
name: string;
label: string;
description: string;
parameters: Record<string, unknown>;
}[] = [
{
name: "web_search",
label: "联网搜索",
description:
"搜索互联网获取最新信息。需要查实时/最新资料、新闻、价格、版本、文档时用它；query 写具体关键词。返回标题、链接与摘要，引用时标注来源链接。",
parameters: {
type: "object",
properties: {
query: { type: "string", description: "搜索关键词，具体明确"},
max_results: {
type: "integer",
description: "返回条数，1-8，默认 5",
},
},
required: ["query"],
},
},
{
name: "fetch_url",
label: "读网页",
description:
"打开一个 https 网页链接并返回正文文本。搜索结果不够、或用户给了链接需要读全文时用它。只读公开网页。",
parameters: {
type: "object",
properties: {
url: { type: "string", description: "要读取的 https 网页地址"},
},
required: ["url"],
},
},
{
name: "current_time",
label: "当前时间",
description:
"获取当前日期时间。涉及今天/现在/时效判断时先用它，不要凭记忆猜日期。",
parameters: {
type: "object",
properties: {
timezone: {
type: "string",
description: "IANA 时区，如 Asia/Shanghai，默认 Asia/Shanghai",
},
},
},
},
{
name: "search_session_history",
label: "查会话历史",
description:
"在本会话的旧消息里按关键词查原文（上下文摘要之外的细节）。返回消息 id、发送者与原文摘录；需要某条完整原文时可在回复末尾写 [[回读:#id]]，下一轮会自动补入。",
parameters: {
type: "object",
properties: {
query: { type: "string", description: "要在旧消息里找的关键词"},
limit: { type: "integer", description: "返回条数，1-8，默认 5"},
},
required: ["query"],
},
},
{
name: "calculator",
label: "计算器",
description:
"精确计算数学表达式，不要心算大数或多步运算。支持 + - * / % ^、括号、sqrt/abs/round/floor/ceil/log/ln/exp/sin/cos/tan/min/max/pow 与常量 pi/e（三角函数用弧度）。",
parameters: {
type: "object",
properties: {
expression: {
type: "string",
description: "数学表达式，如 (1280*0.85+300)/7、sqrt(2)^2、2^10",
},
},
required: ["expression"],
},
},
{
name: "weather",
label: "查天气",
description:
"查某地当前天气与未来几天预报（Open-Meteo 免费公开接口）。问天气、出行、穿衣时用它，不要凭记忆猜。",
parameters: {
type: "object",
properties: {
city: { type: "string", description: "城市名，如 福州、北京、Tokyo"},
days: {
type: "integer",
description: "预报天数，1-7，默认 3（含今天）",
},
},
required: ["city"],
},
},
{
name: "exchange_rate",
label: "查汇率",
description:
"查货币汇率并换算金额（Frankfurter 欧洲央行参考汇率，非实时交易价）。涉及外币换算时用它，不要凭记忆报汇率。",
parameters: {
type: "object",
properties: {
from: { type: "string", description: "源货币代码或中文名，如 USD、美元"},
to: { type: "string", description: "目标货币代码或中文名，如 CNY、人民币"},
amount: { type: "number", description: "要换算的金额，默认 1"},
},
required: ["from", "to"],
},
},
{
name: "translate",
label: "翻译辅助",
description:
"机翻一段文本作对照（MyMemory 免费接口，额度有限）。长文或文学翻译以你自己的译文为主，工具结果只作参考；接口不可用时它会明说，你自己翻译并标注是模型翻译。",
parameters: {
type: "object",
properties: {
text: { type: "string", description: "要翻译的文本（500 字内）"},
from: {
type: "string",
description: "源语言代码，如 zh-CN、en、ja；不确定写 auto",
},
to: { type: "string", description: "目标语言代码，如 en、zh-CN、ja"},
},
required: ["text", "to"],
},
},
{
name: "unit_convert",
label: "单位换算",
description:
"单位换算：长度/质量/体积/面积/速度/数据/时间/压力/能量/温度。支持中文单位名（斤、亩、公里、摄氏度等）。",
parameters: {
type: "object",
properties: {
value: { type: "number", description: "数值"},
from: { type: "string", description: "源单位，如 km、斤、°C、MB"},
to: { type: "string", description: "目标单位，如 mi、kg、°F、GB"},
},
required: ["value", "from", "to"],
},
},
{
name: "date_calc",
label: "日期计算",
description:
"日期计算：diff 两日期相差天数、add 日期加减天/周/月/年、weekday 查星期几、until 距某日期还有多少天。不要凭记忆数日子。",
parameters: {
type: "object",
properties: {
operation: {
type: "string",
description: "diff / add / weekday / until",
},
date: { type: "string", description: "日期 YYYY-MM-DD"},
other_date: { type: "string", description: "diff 时的另一个日期"},
amount: { type: "number", description: "add 时加减的数量（可为负）"},
unit: { type: "string", description: "add 的单位 day/week/month/year"},
},
required: ["operation", "date"],
},
},
];

export function toolDefinitions(): Record<string, unknown>[] {
return TOOL_REGISTRY.map((tool) => ({
type: "function",
function: {
name: tool.name,
description: tool.description,
parameters: tool.parameters,
},
}));
}

export function toolLabel(name: string): string {
return TOOL_REGISTRY.find((tool) => tool.name === name)?.label?? name;
}

export const MAX_TOOL_STEPS = 6;

export function toolSystemNote(searchConfigured: boolean): string {
const names = TOOL_REGISTRY.map(
(tool) => `${tool.name}（${tool.label}）`,
).join("、");
return [
`本次开启了工具调用，你可以自己决定调用：${names}。`,
"需要最新信息就先 web_search，摘要不够再 fetch_url 读原文；涉及日期先 current_time、数日子用 date_calc；摘要里没有的旧细节用 search_session_history 查原文。算数用 calculator 不要心算，天气用 weather、汇率用 exchange_rate、单位换算用 unit_convert、翻译对照用 translate——这些都有真实数据源，不要凭记忆编造数字、价格、版本或链接；引用搜索/网页内容时标注来源链接。工具结果不够就继续调，最多 6 步，之后必须给出最终答复。",
searchConfigured
? ""
: "注意：web_search 目前没有配置搜索服务 Key，调用会返回不可用——遇到这种情况不要假装联网，如实告诉用户去指挥台「联网搜索」填 Tavily/Brave Key 后再试；fetch_url 读用户给的链接与计算/天气/汇率/翻译/单位/日期等其他工具仍可用。",
]
.filter(Boolean)
.join("\n");
}

// 解析一轮响应里的 tool_calls（兼容 function_call 旧格式与
// arguments 为对象/字符串两种形状）。解析不了的条目丢弃，不让
// 一条坏数据毁掉整轮。
export function parseToolCalls(message: unknown): ToolCallRequest[] {
if (!message || typeof message!== "object") return [];
const record = message as Record<string, unknown>;
const rawList: unknown[] = Array.isArray(record.tool_calls)
? record.tool_calls
: record.function_call
? [{ id: "call_legacy", function: record.function_call}]
: [];
const calls: ToolCallRequest[] = [];
for (const [index, raw] of rawList.entries()) {
if (!raw || typeof raw!== "object") continue;
const entry = raw as Record<string, unknown>;
const fn = (entry.function?? entry) as Record<string, unknown>;
const name = typeof fn.name === "string"? fn.name.trim(): "";
if (!name) continue;
const argsRaw =
typeof fn.arguments === "string"
? fn.arguments
: fn.arguments && typeof fn.arguments === "object"
? JSON.stringify(fn.arguments)
: "{}";
let args: Record<string, unknown> = {};
try {
const parsed: unknown = JSON.parse(argsRaw || "{}");
if (parsed && typeof parsed === "object" &&!Array.isArray(parsed)) {
args = parsed as Record<string, unknown>;
}
} catch {
args = {};
}
calls.push({
id:
typeof entry.id === "string" && entry.id
? entry.id
: `call_${index}`,
name,
args,
argsRaw,
});
}
return calls;
}

export function summarizeArgs(call: ToolCallRequest): string {
const pick = (key: string): string =>
typeof call.args[key] === "string"? (call.args[key] as string): "";
const main =
pick("query") ||
pick("url") ||
pick("expression") ||
pick("city") ||
pick("text") ||
pick("date") ||
(pick("from") && pick("to") ? `${pick("from")} → ${pick("to")}` : "") ||
pick("timezone") ||
call.argsRaw;
const text = main.replace(/\s+/g, " ").trim();
return text.length > 120? `${text.slice(0, 120)}…`: text;
}

export function summarizeResult(text: string): string {
const flat = text.replace(/\s+/g, " ").trim();
return flat.length > 160? `${flat.slice(0, 160)}…`: flat;
}

export function addUsage(
total: UsageInfo | null,
next: UsageInfo | null,
): UsageInfo | null {
if (!next) return total;
if (!total) return next;
const sum = (a: number | null, b: number | null): number | null =>
a === null && b === null? null: (a?? 0) + (b?? 0);
return {
inputTokens: sum(total.inputTokens, next.inputTokens),
outputTokens: sum(total.outputTokens, next.outputTokens),
totalTokens: sum(total.totalTokens, next.totalTokens),
};
}

// 通道不支持 function calling 的标记错误：调用方（actions）在
// 接口明确拒绝 tools 参数时抛它，循环据此降级「先搜后答」，
// 不把通道不支持误报成模型失败。
export class ToolsUnsupportedError extends Error {}

export type AgentLoopResult = {
content: string;
reasoning: string;
usage: UsageInfo | null;
trace: ToolStep[];
// 非空 = 走了降级路径，文案如实说明降级方式，界面/正文标注。
degradedNote: string;
};

// 循环驱动：messages 由调用方组装好（原生多轮或整段），循环只
// 负责追加 assistant tool_calls 与 tool 结果、执行工具、累计
// usage 与轨迹、步数封顶。callModel(messages, withTools) 做一次
// 真实 API 调用；executeTool 真正执行一个工具并返回给模型的
// 结果文本（失败也返回文本说明，不抛错中断循环——模型看到失败
// 原因可以换个查法，这正是智能体的样子）。
export async function runAgentLoop(args: {
messages: Record<string, unknown>[];
callModel: (
messages: Record<string, unknown>[],
withTools: boolean,
) => Promise<ModelTurn>;
executeTool: (call: ToolCallRequest) => Promise<{ text: string; ok: boolean}>;
// 通道不支持工具时的降级材料：调用方先搜一次把结果给进来
// （没有搜索 Key 时为空串），循环注入后无工具再答，并标注。
degradeSearchText: () => Promise<string>;
onStep?: (trace: ToolStep[], stage: string) => Promise<void>;
shouldStop?: () => Promise<boolean>;
maxSteps?: number;
}): Promise<AgentLoopResult> {
const maxSteps = args.maxSteps?? MAX_TOOL_STEPS;
const messages = [...args.messages];
const trace: ToolStep[] = [];
let usage: UsageInfo | null = null;
let reasoning = "";
let strippedReasoningField = false;

const callWithRecovery = async (
withTools: boolean,
): Promise<ModelTurn> => {
try {
return await args.callModel(messages, withTools);
} catch (error) {
const status = (error as { status?: number})?.status;
// 个别通道拒绝回传 reasoning_content：去掉该字段重试一次，
// 不因格式细节让整轮工具调用失败。
if (
(status === 400 || status === 422) &&
!strippedReasoningField &&
messages.some((message) => "reasoning_content" in message)
) {
strippedReasoningField = true;
for (const message of messages) delete message.reasoning_content;
return await args.callModel(messages, withTools);
}
throw error;
}
};

for (let step = 1; step <= maxSteps + 1; step += 1) {
if (args.shouldStop && (await args.shouldStop())) {
throw new Error("已停止生成");
}
const lastChance = step > maxSteps;
let turn: ModelTurn;
try {
turn = await callWithRecovery(!lastChance);
} catch (error) {
if (!(error instanceof ToolsUnsupportedError) || trace.length > 0) {
throw error;
}
// 降级「先搜后答」：通道不支持 function calling 时，空间先
// 按用户问题搜一次、把材料注入，再无工具调用一次。轨迹里
// 如实记一步降级搜索，正文前标注，不假装模型自己调了工具。
const started = Date.now();
const searchText = await args.degradeSearchText().catch(() => "");
trace.push({
step: 1,
tool: "web_search",
argsSummary: "通道不支持工具调用，降级为先搜后答",
resultSummary: searchText
? summarizeResult(searchText)
: "没有可用的搜索结果（未配置搜索 Key 或搜索失败）",
durationMs: Date.now() - started,
ok: searchText.length > 0,
});
if (args.onStep) {
await args.onStep(trace, "通道不支持工具调用，已降级先搜后答");
}
messages.push({
role: "user",
content: searchText
? `（该座位通道不支持模型自主工具调用，空间已按你的问题先搜一次，以下是搜索结果，请基于它回答并标注来源链接）\n\n${searchText}`
: "该座位通道不支持模型自主工具调用，且当前没有可用的联网搜索结果（未配置搜索 Key 或搜索失败）。请如实说明本次没能联网，基于已有知识回答，并提醒用户去指挥台「联网搜索」填 Tavily/Brave Key。",
});
const finalTurn = await callWithRecovery(false);
return {
content: finalTurn.content,
reasoning: finalTurn.reasoning,
usage: addUsage(usage, finalTurn.usage),
trace,
degradedNote: searchText
? "该通道不支持模型自主调用工具，本次已降级为先搜后答。"
: "该通道不支持模型自主调用工具，且没有可用的联网搜索结果，本次未联网。",
};
}
usage = addUsage(usage, turn.usage);
if (turn.reasoning) {
reasoning = reasoning
? `${reasoning}\n\n${turn.reasoning}`
: turn.reasoning;
}
if (turn.toolCalls.length === 0 || lastChance) {
return {
content:
turn.content.trim() ||
(trace.length > 0
? "（已调用工具查资料，但模型最后一轮没有给出正文答复。可以再问一次，或换一位成员。）"
: turn.content),
reasoning,
usage,
trace,
degradedNote: "",
};
}
// 模型决定调工具：把 assistant 的 tool_calls 原样回传
// （含 reasoning_content，DeepSeek 思考模式要求），逐个执行
// 后以 tool 角色回喂结果，再进入下一轮由模型决定。
// 单轮并行工具上限 + 重复 id 规范化：模型一轮发大量调用也
// 只执行前 4 个，回传与 tool 结果用同一套规范化 id。
const seenCallIds = new Set<string>();
const cappedCalls = turn.toolCalls.slice(0, 4).map((call, index) => {
let id = call.id || `call-${step}-${index}`;
if (seenCallIds.has(id)) id = `${id}-${index}`;
seenCallIds.add(id);
return { ...call, id };
});
messages.push({
role: "assistant",
content: turn.content || null,
...(turn.reasoning? { reasoning_content: turn.reasoning}: {}),
tool_calls: cappedCalls.map((call) => ({
id: call.id,
type: "function",
function: { name: call.name, arguments: call.argsRaw || "{}"},
})),
});
const results = await Promise.all(
cappedCalls.map(async (call) => {
const started = Date.now();
const outcome = await args
.executeTool(call)
.catch((error: unknown) => ({
text: `工具 ${call.name} 执行失败：${error instanceof Error? error.message: "未知错误"}。请换个方式继续，或如实说明查不到。`,
ok: false,
}));
return { call, outcome, durationMs: Date.now() - started};
}),
);
for (const { call, outcome, durationMs} of results) {
trace.push({
step,
tool: call.name,
argsSummary: summarizeArgs(call),
resultSummary: summarizeResult(outcome.text),
durationMs,
ok: outcome.ok,
});
messages.push({
role: "tool",
tool_call_id: call.id,
content: outcome.text.slice(0, 12000),
});
}
if (args.onStep) {
const names = cappedCalls
.map((call) => toolLabel(call.name))
.join("、");
await args.onStep(
trace,
step >= maxSteps
? `已用满 ${maxSteps} 步工具，正在整理答复`
: `工具第 ${step} 步完成（${names}），模型继续判断`,
);
}
if (step === maxSteps) {
messages.push({
role: "user",
content: `请不要再调用工具，基于已获得的材料直接给出最终答复，并标注来源链接。`,
});
}
}
// 循环结构保证在 lastChance 返回；这里只是类型兜底。
throw new Error("工具调用循环异常结束");
}

// ---- 搜索结果格式化（纯函数，沙箱可测） ----------------------------

export function formatTavilyResults(parsed: unknown): string {
const record = (parsed?? {}) as Record<string, unknown>;
const results = Array.isArray(record.results)? record.results: [];
const lines: string[] = [];
const answer = typeof record.answer === "string"? record.answer.trim(): "";
if (answer) lines.push(`搜索摘要：${answer}`);
for (const [index, raw] of results.entries()) {
if (!raw || typeof raw!== "object") continue;
const item = raw as Record<string, unknown>;
const title = typeof item.title === "string"? item.title: "（无标题）";
const url = typeof item.url === "string"? item.url: "";
const content =
typeof item.content === "string"? item.content.trim(): "";
lines.push(
`${index + 1}. ${title}\n ${url}${content? `\n ${content.slice(0, 600)}`: ""}`,
);
}
return lines.join("\n\n");
}

export function formatBraveResults(parsed: unknown): string {
const record = (parsed?? {}) as Record<string, unknown>;
const web = (record.web?? {}) as Record<string, unknown>;
const results = Array.isArray(web.results)? web.results: [];
const lines: string[] = [];
for (const [index, raw] of results.entries()) {
if (!raw || typeof raw!== "object") continue;
const item = raw as Record<string, unknown>;
const title = typeof item.title === "string"? item.title: "（无标题）";
const url = typeof item.url === "string"? item.url: "";
const description =
typeof item.description === "string"? item.description.trim(): "";
lines.push(
`${index + 1}. ${title}\n ${url}${description? `\n ${description.slice(0, 600)}`: ""}`,
);
}
return lines.join("\n\n");
}

// 网页 HTML → 正文文本（去脚本/样式/标签，保留段落换行）。不是
// 完美的 readability，但对模型读资料足够，且不引新依赖。
export function htmlToText(html: string): string {
let text = html
.replace(/<script[\s\S]*?<\/script>/gi, " ")
.replace(/<style[\s\S]*?<\/style>/gi, " ")
.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
.replace(/<!--[\s\S]*?-->/g, " ");
const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
const title = titleMatch?.[1]
? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim()
: "";
text = text
.replace(/<head[\s\S]*?<\/head>/gi, " ")
.replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote|pre)>/gi, "\n")
.replace(/<br\s*\/?>/gi, "\n")
.replace(/<[^>]+>/g, " ");
text = decodeEntities(text)
.split("\n")
.map((line) => line.replace(/[ \t ]+/g, " ").trim())
.filter(Boolean)
.join("\n");
return title? `${title}\n\n${text}`: text;
}

function decodeEntities(text: string): string {
return text
.replace(/&nbsp;/gi, " ")
.replace(/&amp;/gi, "&")
.replace(/&lt;/gi, "<")
.replace(/&gt;/gi, ">")
.replace(/&quot;/gi, '"')
.replace(/&#39;|&apos;/gi, "'")
.replace(/&#[xX]([0-9a-fA-F]+);/g, (_, code: string) => {
const value = Number.parseInt(code, 16);
return Number.isFinite(value) && value > 0 && value < 0x110000
? String.fromCodePoint(value)
: "";
})
.replace(/&#(\d+);/g, (_, code: string) => {
const value = Number(code);
return Number.isFinite(value) && value > 0 && value < 0x110000
? String.fromCodePoint(value)
: "";
});
}
