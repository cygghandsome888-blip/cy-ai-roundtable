// Roundtable feature surfaces added in the four-batch upgrade:
// slash commands, discussion templates, Cmd+K command palette,
// generated-image gallery, side-by-side reply comparison and the
// keyboard-shortcut help sheet. Kept out of App.tsx so the main file
// stops growing; everything here is menu/panel UI, no resident rows.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
export type Member = State["members"][number];
export type Message = State["messages"][number];
export type Session = State["sessions"][number];
export type Skill = State["skills"][number];
export type Discussion = State["discussions"][number];

// 技能自动匹配预览（与服务端 matchSkill 同规则，改一处改两处）：
// 技能名出现在草稿里算强匹配，触发词按词长计分，最高分胜。
export function matchSkillPreview(
skills: Skill[],
text: string,
): Skill | null {
const haystack = text.toLowerCase();
if (!haystack.trim()) return null;
let best: Skill | null = null;
let bestScore = 0;
for (const skill of skills) {
if (!skill.enabled || skill.kind !== "skill") continue;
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
(score === bestScore && score > 0 && best !== null && skill.sortOrder < best.sortOrder)
) {
best = skill;
bestScore = score;
}
}
return bestScore > 0 ? best : null;
}

export const SLASH_COMMANDS: {
name: string;
args: string;
hint: string;
}[] = [
{ name: "compact", args: "", hint: "压缩当前会话上下文"},
{ name: "fork", args: "[标题]", hint: "分支整个会话"},
{ name: "model", args: "[成员]", hint: "选择成员模型"},
{ name: "context", args: "", hint: "打开上下文面板"},
{ name: "export", args: "[md|json]", hint: "导出当前会话"},
{ name: "clear", args: "", hint: "清空当前会话记录"},
{ name: "review", args: "", hint: "第二轮互评：成员看彼此回复后反驳补充"},
{ name: "synthesis", args: "", hint: "总管综合：共识 / 分歧 / 建议结论"},
{ name: "debate", args: "[on|off]", hint: "第二轮互评自动开关（默认关）"},
{ name: "discuss", args: "[话题]", hint: "开启自主讨论：总管主持、多轮交锋、总结表态"},
{ name: "tools", args: "[on|off]", hint: "联网/工具开关：搜索/天气/汇率/计算等只读工具（默认关）"},
{ name: "skill", args: "[名称]", hint: "为下一条消息指定技能包（外部模型生效）"},
{ name: "skills", args: "", hint: "打开指挥台技能包管理"},
{ name: "template", args: "[名称]", hint: "讨论模板：头脑风暴 / 评审 / 决策 / 代码审查"},
{ name: "gallery", args: "", hint: "生成图画廊"},
{ name: "search", args: "[关键词]", hint: "打开命令面板搜索"},
{ name: "help", args: "", hint: "快捷键与命令帮助"},
];

export type DiscussionTemplate = {
name: string;
hint: string;
// Vendor keywords matched against member names to preselect seats.
seats: string[];
prompt: string;
};

export const TEMPLATES: DiscussionTemplate[] = [
{
name: "头脑风暴",
hint: "多角度发散，先不评判",
seats: ["Gemini", "GLM", "DeepSeek", "OpenAI"],
prompt:
"请围绕下面的主题各自发散：先不评判对错，每人给出至少 5 个不同角度的想法，标出你最看好的一个并说理由。主题是：",
},
{
name: "评审",
hint: "挑问题、给修改建议",
seats: ["GLM", "DeepSeek", "OpenAI"],
prompt:
"请评审下面的方案/文本：先指出最关键的 3 个问题（按严重程度排序），再给出可执行的修改建议，最后给一个总体判断。内容是：",
},
{
name: "决策",
hint: "利弊、风险、建议结论",
seats: ["Gemini", "GLM", "OpenAI"],
prompt:
"请帮我做这个决定：列出每个选项的利弊与主要风险，说明你推荐哪一个、为什么，以及什么情况下应该改选另一个。问题是：",
},
{
name: "代码审查",
hint: "bug、安全、性能",
seats: ["DeepSeek", "GLM", "OpenAI"],
prompt:
"请审查下面的代码：优先找 bug 与安全问题，其次性能与可维护性；每个问题标出位置、影响和修复写法。代码是：\n",
},
];

export function routeLabel(route: string): string {
switch (route) {
case "api-direct":
return "API 直连";
case "hub":
return "Hub 直连";
case "relay":
return "总管中转";
case "host":
return "总管";
default:
return "";
}
}

export function usageLabel(message: Message): string {
const parts: string[] = [];
if (message.usageInputTokens!== null || message.usageOutputTokens!== null) {
parts.push(
`入 ${message.usageInputTokens?? "?"} · 出 ${message.usageOutputTokens?? "?"} token`,
);
} else if (message.usageTotalTokens!== null) {
parts.push(`${message.usageTotalTokens} token`);
}
if (message.durationMs!== null) {
parts.push(
message.durationMs >= 1000
? `${(message.durationMs / 1000).toFixed(1)} 秒`
: `${message.durationMs} ms`,
);
}
const route = routeLabel(message.route);
if (route) parts.push(route);
return parts.join(" · ");
}

// 健康文案只认真实调用：存 Key 时的模型列表验证不算成功。没真实
// 调用过就直说「Key 已验证 · 未真实调用」，真实成功后才出现
// 「最近一次成功 + 平均耗时」。
export function healthLabel(member: Member): string {
if (member.apiCredentialBroken) {
return "直连凭据已失效 · 自动走总管中转 · 指挥台重填 Key 恢复直连";
}
if (!member.apiDirect && member.apiDirectSuccessCount === 0 && member.apiDirectFailCount === 0) {
return "";
}
if (member.apiDirectSuccessCount === 0 && member.apiDirectFailCount === 0) {
return member.apiDirectLastError
? `最近失败：${member.apiDirectLastError.slice(0, 60)}`
: "Key 已验证 · 未真实调用";
}
const parts: string[] = [];
if (member.apiDirectSuccessCount > 0 && !member.apiDirectLastError) {
parts.push("最近一次成功");
}
if (member.apiDirectAvgMs!== null && member.apiDirectSuccessCount > 0) {
parts.push(
`平均 ${(member.apiDirectAvgMs / 1000).toFixed(1)} 秒`,
);
}
parts.push(
`成功 ${member.apiDirectSuccessCount} · 失败 ${member.apiDirectFailCount}`,
);
if (member.apiDirectLastError) {
parts.push(`最近失败：${member.apiDirectLastError.slice(0, 60)}`);
}
return parts.join(" · ");
}

export function downloadText(filename: string, content: string, mimeType: string) {
const blob = new Blob([content], { type: `${mimeType};charset=utf-8`});
const url = URL.createObjectURL(blob);
const anchor = document.createElement("a");
anchor.href = url;
anchor.download = filename;
document.body.appendChild(anchor);
anchor.click();
anchor.remove();
window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function Sheet({
label,
onClose,
children,
wide = false,
}: {
label: string;
onClose: () => void;
children: ReactNode;
wide?: boolean;
}) {
const panelRef = useRef<HTMLDivElement>(null);
const sheetIdRef = useRef(Symbol("sheet"));
useEffect(() => {
const host = globalThis as typeof globalThis & { __roundtableSheetStack?: symbol[] };
const stack = (host.__roundtableSheetStack ??= []);
const id = sheetIdRef.current;
stack.push(id);
const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
const frame = window.requestAnimationFrame(() => {
const panel = panelRef.current;
if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
});
const onKey = (event: KeyboardEvent) => {
if (event.key !== "Escape") return;
if (stack[stack.length - 1] !== id) return;
event.preventDefault();
event.stopPropagation();
onClose();
};
window.addEventListener("keydown", onKey);
return () => {
window.cancelAnimationFrame(frame);
window.removeEventListener("keydown", onKey);
const index = stack.indexOf(id);
if (index >= 0) stack.splice(index, 1);
if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
};
}, [onClose]);
return (
<div
className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-[2px] sm:items-center sm:p-6"
role="dialog"
aria-modal="true"
aria-label={label}
>
<button
type="button"
aria-label={`关闭${label}`}
className="absolute inset-0 h-full w-full cursor-default hover:bg-transparent hover:bg-none active:bg-transparent active:bg-none"
onClick={onClose}
/>
<div
ref={panelRef}
tabIndex={-1}
onKeyDown={(event) => {
if (event.key !== "Tab") return;
const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter((node) => node.offsetParent !== null);
if (focusable.length === 0) return;
const first = focusable[0];
const last = focusable[focusable.length - 1];
if (!first || !last) return;
if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}}
className={`panel-in relative max-h-[92dvh] w-full overflow-y-auto rounded-t-[24px] border border-[var(--border)] bg-[var(--surface)] p-5 pb-safe shadow-[var(--shadow-pop)] outline-none sm:rounded-[24px] sm:pb-5 ${
wide? "max-w-4xl": "max-w-lg"
}`}
>
{children}
</div>
</div>
);
}

export function HelpSheet({ onClose}: { onClose: () => void}) {
const shortcuts: [string, string][] = [
["⌘K / Ctrl+K", "命令面板：搜会话、消息、成员与动作"],
["⌘/ 或 /help", "打开本帮助"],
["Enter", "发送（等待生成时排队下一条）"],
["Shift+Enter", "换行"],
["@成员", "指定回复者（打 @ 弹菜单，↑↓ 选择）"],
["/命令", "斜杠命令（见下方）"],
["↑（输入框为空）", "编辑上一条问题并重新生成"],
["Esc", "关闭菜单 / 取消编辑"],
["拖动左栏分隔线", "调整会话区与成员区比例，双击恢复默认"],
];
return (
<Sheet label="快捷键与命令帮助" onClose={onClose}>
<h2 className="font-display text-xl font-semibold">快捷键与命令</h2>
<div className="mt-4 space-y-1.5">
{shortcuts.map(([key, hint]) => (
<div key={key} className="flex items-baseline gap-3 text-sm">
<kbd className="w-36 shrink-0 rounded-md bg-[var(--surface-alt)] px-2 py-0.5 text-center text-[13px] font-medium">
{key}
</kbd>
<span className="text-[var(--dim)]">{hint}</span>
</div>
))}
</div>
<h3 className="mt-6 text-sm font-semibold">斜杠命令</h3>
<div className="mt-2 space-y-1.5">
{SLASH_COMMANDS.map((command) => (
<div key={command.name} className="flex items-baseline gap-3 text-sm">
<code className="w-36 shrink-0 rounded-md bg-[var(--surface-alt)] px-2 py-0.5 text-center text-[13px]">
/{command.name}
{command.args? ` ${command.args}`: ""}
</code>
<span className="text-[var(--dim)]">{command.hint}</span>
</div>
))}
</div>
<button
type="button"
onClick={onClose}
className="mt-6 w-full rounded-full border border-[var(--border)] py-2.5 text-[15px] font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
关闭
</button>
</Sheet>
);
}

export type PaletteAction = {
id: string;
label: string;
hint: string;
run: () => void;
};

export function CommandPalette({
sessions,
members,
actions,
initialQuery,
onClose,
onOpenSession,
onOpenMember,
onJumpMessage,
}: {
sessions: Session[];
members: Member[];
actions: PaletteAction[];
initialQuery: string;
onClose: () => void;
onOpenSession: (session: Session) => void;
onOpenMember: (member: Member) => void;
onJumpMessage: (sessionId: number, messageId: number) => void;
}) {
const [query, setQuery] = useState(initialQuery);
const [debounced, setDebounced] = useState(initialQuery);
const [selectedIndex, setSelectedIndex] = useState(0);
useEffect(() => {
const timer = window.setTimeout(() => setDebounced(query.trim()), 250);
return () => window.clearTimeout(timer);
}, [query]);
const search = useQuery({
queryKey: ["roundtable-search", debounced],
queryFn: () => api.searchMessages({ query: debounced, limit: 30}),
enabled: debounced.length >= 1,
});
const needle = query.trim().toLowerCase();
const matchedSessions = useMemo(
() =>
sessions
.filter(
(session) =>
!needle ||
session.title.toLowerCase().includes(needle) ||
session.lastMessagePreview.toLowerCase().includes(needle),
)
.slice(0, 8),
[sessions, needle],
);
const matchedMembers = useMemo(
() =>
members
.filter(
(member) =>
member.kind === "ai" &&
(!needle ||
member.name.toLowerCase().includes(needle) ||
member.role.toLowerCase().includes(needle)),
)
.slice(0, 6),
[members, needle],
);
const matchedActions = useMemo(
() =>
actions.filter(
(action) =>
!needle ||
action.label.toLowerCase().includes(needle) ||
action.hint.toLowerCase().includes(needle),
),
[actions, needle],
);
const flatItems: { run: () => void }[] = [
...matchedActions.map((action) => ({ run: () => { onClose(); action.run(); } })),
...matchedSessions.map((session) => ({ run: () => { onOpenSession(session); onClose(); } })),
...(search.data?.results ?? []).map((result) => ({ run: () => { onJumpMessage(result.sessionId, result.messageId); onClose(); } })),
...matchedMembers.map((member) => ({ run: () => { onOpenMember(member); onClose(); } })),
];
useEffect(() => {
document.getElementById(`palette-option-${selectedIndex}`)?.scrollIntoView({ block: "nearest" });
}, [selectedIndex]);
const rowClass = (index: number) =>
`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-alt)] ${index === selectedIndex ? "bg-[var(--surface-alt)]" : ""}`;
return (
<div
className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-3 pt-[10dvh] backdrop-blur-[2px]"
role="dialog"
aria-modal="true"
aria-label="命令面板"
>
<button
type="button"
aria-label="关闭命令面板"
className="absolute inset-0 h-full w-full cursor-default hover:bg-transparent hover:bg-none active:bg-transparent active:bg-none"
onClick={onClose}
/>
<div className="panel-in relative w-full max-w-xl overflow-hidden rounded-3xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-pop)]">
<input
{...FIELDS.searchMessages.query}
autoFocus
value={query}
onChange={(event) => { setQuery(event.target.value); setSelectedIndex(0); }}
onKeyDown={(event) => {
if (event.key === "Escape") onClose();
if (event.key === "ArrowDown" || event.key === "ArrowUp") {
event.preventDefault();
setSelectedIndex((prev) => {
if (flatItems.length === 0) return 0;
const delta = event.key === "ArrowDown" ? 1 : -1;
return (prev + delta + flatItems.length) % flatItems.length;
});
}
if (event.key === "Tab") { event.preventDefault(); return; }
if (
event.key === "Enter" &&
!event.nativeEvent.isComposing &&
event.keyCode !== 229 &&
debounced === query.trim() &&
!search.isFetching
) {
const item = flatItems[Math.min(selectedIndex, flatItems.length - 1)];
if (item) item.run();
}
}}
aria-label="搜索会话、消息、成员或动作"
role="combobox"
aria-expanded="true"
aria-controls="palette-listbox"
aria-activedescendant={flatItems.length > 0 ? `palette-option-${Math.min(selectedIndex, flatItems.length - 1)}` : undefined}
placeholder="搜会话、消息、成员，或输入动作…"
className="w-full border-b border-[var(--border)] bg-transparent px-5 py-4 text-base outline-none placeholder:text-[var(--faint)]"
/>
<p className="sr-only" role="status" aria-live="polite">{flatItems.length} 个结果，当前第 {flatItems.length > 0 ? Math.min(selectedIndex + 1, flatItems.length) : 0} 个</p>
<div id="palette-listbox" role="listbox" aria-label="命令面板结果" className="max-h-[62dvh] overflow-y-auto p-2">
{matchedActions.length > 0 && (
<>
<p className="px-3 pt-2 pb-1 text-xs font-medium text-[var(--faint)]">
动作
</p>
{matchedActions.map((action, index) => (
<button
key={action.id}
id={`palette-option-${index}`}
role="option"
aria-selected={index === selectedIndex}
type="button"
aria-label={`执行动作：${action.label}`}
onClick={() => {
onClose();
action.run();
}}
className={rowClass(index)}
>
<span className="min-w-0 flex-1">
<span className="block truncate text-[15px] font-medium">
{action.label}
</span>
<span className="block truncate text-[13px] text-[var(--dim)]">
{action.hint}
</span>
</span>
</button>
))}
</>
)}
{matchedSessions.length > 0 && (
<>
<p className="px-3 pt-2 pb-1 text-xs font-medium text-[var(--faint)]">
会话
</p>
{matchedSessions.map((session, index) => (
<button
key={session.id}
id={`palette-option-${matchedActions.length + index}`}
role="option"
aria-selected={matchedActions.length + index === selectedIndex}
type="button"
aria-label={`打开会话 ${session.title}`}
onClick={() => {
onOpenSession(session);
onClose();
}}
className={rowClass(matchedActions.length + index)}
>
<span className="min-w-0 flex-1">
<span className="block truncate text-[15px] font-medium">
{session.pinned ? "置顶 · " : ""}
{session.title}
{session.archived? "（已归档）": ""}
</span>
<span className="block truncate text-[13px] text-[var(--dim)]">
{session.lastMessagePreview || "暂无消息"}
</span>
</span>
</button>
))}
</>
)}
{debounced.length >= 1 && (
<>
<p className="px-3 pt-2 pb-1 text-xs font-medium text-[var(--faint)]">
消息{search.isPending? "（搜索中…）": ""}
</p>
{(search.data?.results?? []).map((result, index) => (
<button
key={result.messageId}
id={`palette-option-${matchedActions.length + matchedSessions.length + index}`}
role="option"
aria-selected={matchedActions.length + matchedSessions.length + index === selectedIndex}
type="button"
aria-label={`跳到会话 ${result.sessionTitle} 里的消息：${result.excerpt.slice(0, 40)}`}
onClick={() => {
onJumpMessage(result.sessionId, result.messageId);
onClose();
}}
className={rowClass(matchedActions.length + matchedSessions.length + index)}
>
<span className="min-w-0 flex-1">
<span className="block truncate text-[15px]">
{result.excerpt}
</span>
<span className="block truncate text-[13px] text-[var(--dim)]">
{result.senderName} · {result.sessionTitle}
</span>
</span>
</button>
))}
{search.isError ? (
<p className="flex items-center gap-2 px-3 py-2 text-sm text-[var(--danger)]" role="alert">
消息搜索失败。
<button type="button" aria-label="重试消息搜索" onClick={() => void search.refetch()} className="rounded-full border border-[var(--border)] px-2.5 py-0.5 text-xs font-medium text-[var(--text)]">重试</button>
</p>
) : !search.isPending && (search.data?.results.length?? 0) === 0 && (
<p className="px-3 py-2 text-sm text-[var(--dim)]">
没有消息包含「{debounced}」。
</p>
)}
</>
)}
{matchedMembers.length > 0 && (
<>
<p className="px-3 pt-2 pb-1 text-xs font-medium text-[var(--faint)]">
成员
</p>
{matchedMembers.map((member, index) => (
<button
key={member.id}
id={`palette-option-${matchedActions.length + matchedSessions.length + (search.data?.results.length ?? 0) + index}`}
role="option"
aria-selected={matchedActions.length + matchedSessions.length + (search.data?.results.length ?? 0) + index === selectedIndex}
type="button"
aria-label={`打开成员 ${member.name}`}
onClick={() => {
onOpenMember(member);
onClose();
}}
className={rowClass(matchedActions.length + matchedSessions.length + (search.data?.results.length ?? 0) + index)}
>
<span className="min-w-0 flex-1">
<span className="block truncate text-[15px] font-medium">
{member.name}
</span>
<span className="block truncate text-[13px] text-[var(--dim)]">
{member.role}
</span>
</span>
</button>
))}
</>
)}
</div>
</div>
</div>
);
}

export function GallerySheet({
onClose,
onUseAsReference,
onOpenSession,
}: {
onClose: () => void;
onUseAsReference: (attachmentId: number, memberId: number | null) => void;
onOpenSession: (sessionId: number, messageId: number) => void;
}) {
const gallery = useQuery({
queryKey: ["roundtable-gallery"],
queryFn: () => api.listGallery({ limit: 120}),
});
const items = gallery.data?.items?? [];
return (
<Sheet label="生成图画廊" onClose={onClose} wide>
<h2 className="font-display text-xl font-semibold">生成图画廊</h2>
<p className="mt-1 text-sm text-[var(--dim)]">
成员生成与 Hub 回复的图片都在这里；点「作参考图」把它带回当前会话输入框再改。
</p>
{gallery.isPending && (
<p className="py-10 text-center text-sm text-[var(--dim)]">正在加载画廊…</p>
)}
{gallery.isError && (
<div className="py-10 text-center" role="alert">
<p className="text-sm text-[var(--danger)]">画廊没加载出来。</p>
<button type="button" aria-label="重试加载画廊" onClick={() => void gallery.refetch()} className="mt-3 rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-medium">重试</button>
</div>
)}
{!gallery.isPending && !gallery.isError && items.length === 0 && (
<p className="py-10 text-center text-sm text-[var(--dim)]">
还没有生成图。@OpenAI生图 或 @Gemini生图 描述画面，第一张就会出现在这里。
</p>
)}
<div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
{items.map((item) => (
<figure
key={item.attachmentId}
className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--bg)]"
>
<button
type="button"
aria-label={`回到会话 ${item.sessionTitle} 查看这张图`}
onClick={() => {
onOpenSession(item.sessionId, item.messageId);
onClose();
}}
className="block w-full"
>
<img
src={item.url}
alt={item.filename}
className="aspect-square w-full object-cover"
loading="lazy"
/>
</button>
<figcaption className="px-3 py-2">
<p className="truncate text-[13px] font-medium">
{item.senderName}
{item.senderModel? (
<span className="ml-1.5 text-[11px] font-normal text-[var(--faint)]">
{item.senderModel}
</span>
): null}
</p>
<p className="truncate text-xs text-[var(--dim)]">
{item.sessionTitle}
</p>
<div className="mt-1.5 flex gap-2">
<button
type="button"
aria-label={`把 ${item.filename} 作参考图带回输入框`}
onClick={() => onUseAsReference(item.attachmentId, item.memberId)}
className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
作参考图
</button>
<a
href={item.url}
download={item.filename}
aria-label={`下载 ${item.filename}`}
className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
下载
</a>
</div>
</figcaption>
</figure>
))}
</div>
<button
type="button"
onClick={onClose}
className="mt-5 w-full rounded-full border border-[var(--border)] py-2.5 text-[15px] font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
关闭
</button>
</Sheet>
);
}

export function CompareSheet({
question,
replies,
renderContent,
onPick,
onClose,
}: {
question: Message;
replies: Message[];
renderContent: (message: Message) => ReactNode;
onPick: (message: Message) => void;
onClose: () => void;
}) {
const [questionExpanded, setQuestionExpanded] = useState(false);
const longQuestion =
question.content.length > 120 || question.content.split("\n").length > 2;
return (
<Sheet label="多回复并排对比" onClose={onClose} wide>
<h2 className="font-display text-xl font-semibold">并排对比</h2>
<p
className={`mt-1 text-sm break-words whitespace-pre-wrap text-[var(--dim)] ${longQuestion && !questionExpanded ? "line-clamp-2" : ""}`}
>
问题：{question.content}
</p>
{longQuestion && (
<button
type="button"
aria-expanded={questionExpanded}
aria-label={`${questionExpanded ? "收起" : "展开"}对比的问题全文`}
onClick={() => setQuestionExpanded((prev) => !prev)}
className="mt-0.5 inline-flex items-center gap-0.5 text-xs font-medium text-[var(--accent-deep)] transition-opacity hover:opacity-75"
>
{questionExpanded ? "收起" : "展开"}
<span
aria-hidden="true"
className={`inline-flex transition-transform duration-200 motion-reduce:transition-none ${questionExpanded ? "rotate-180" : ""}`}
>
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
<path d="m6 9 6 6 6-6" />
</svg>
</span>
</button>
)}
<div
className="mt-4 grid gap-3"
style={{
gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, 260px), 1fr))`,
}}
>
{replies.map((reply) => (
<article
key={reply.id}
className={`rounded-2xl border p-4 ${
reply.picked
? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_6%,transparent)]"
: "border-[var(--border)] bg-[var(--bg)]"
}`}
>
<header className="flex flex-wrap items-baseline gap-x-2">
<span className="text-sm font-semibold">{reply.senderName}</span>
{reply.senderModel && (
<span className="text-[11px] text-[var(--faint)]">
{reply.senderModel}
</span>
)}
{reply.picked && (
<span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-[var(--on-accent)]">
已选优
</span>
)}
</header>
{usageLabel(reply) && (
<p className="mt-0.5 text-[11px] text-[var(--faint)]">
{usageLabel(reply)}
</p>
)}
<div className="mt-2 max-h-[46dvh] overflow-y-auto pr-1">
{renderContent(reply)}
</div>
<button
type="button"
aria-label={
reply.picked
? `取消 ${reply.senderName} 的选优标记`
: `把 ${reply.senderName} 的回复标为最佳`
}
onClick={() => onPick(reply)}
className="mt-3 rounded-full border border-[var(--border)] px-3 py-1.5 text-[13px] font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
{reply.picked? "取消选优": "标为最佳"}
</button>
</article>
))}
</div>
<button
type="button"
onClick={onClose}
className="mt-5 w-full rounded-full border border-[var(--border)] py-2.5 text-[15px] font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
关闭
</button>
</Sheet>
);
}

// ---- Skills 技能包（指挥台） ---------------------------------------
// 外部座位共享的做事方法库：内置五技能可改可删可停用，可自建；
// 接力流水线模板也在这里管理、点「使用」填回输入框。入口只在
// 指挥台 / 命令面板 / /skill，不加常驻按钮行。

const skillInputClass =
"w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--faint)] focus:border-[var(--border-strong)]";

function skillErrorText(error: unknown, fallback: string): string {
return error instanceof Error && error.message ? error.message : fallback;
}

export function SkillsCard({
skills,
onUsePipeline,
}: {
skills: Skill[];
onUsePipeline: (skill: Skill) => void;
}) {
const queryClient = useQueryClient();
const invalidate = () =>
queryClient.invalidateQueries({ queryKey: ["roundtable"] });
const [editingId, setEditingId] = useState<number | "new" | null>(null);
const [form, setForm] = useState({
name: "",
description: "",
triggers: "",
instructions: "",
});
const [error, setError] = useState("");
const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

const save = useMutation({
mutationFn: () =>
api.saveSkill({
id: editingId === "new" || editingId === null ? null : editingId,
name: form.name.trim(),
description: form.description.trim(),
triggers: form.triggers
.split(/[,，、\n]/)
.map((entry) => entry.trim())
.filter(Boolean),
instructions: form.instructions.trim(),
kind: "skill",
pipelineTemplate: "",
enabled: true,
}),
onSuccess: () => {
setEditingId(null);
setError("");
void invalidate();
},
onError: (mutationError) =>
setError(skillErrorText(mutationError, "技能没保存，请再试一次")),
});
const toggle = useMutation({
mutationFn: (skill: Skill) =>
api.toggleSkill({ id: skill.id, enabled: !skill.enabled }),
onSuccess: () => void invalidate(),
onError: (mutationError) =>
setError(skillErrorText(mutationError, "启停没保存，请再试一次")),
});
const remove = useMutation({
mutationFn: (id: number) => api.deleteSkill({ id }),
onSuccess: () => {
setConfirmDeleteId(null);
void invalidate();
},
onError: (mutationError) =>
setError(skillErrorText(mutationError, "没删掉，请再试一次")),
});

const methodSkills = skills.filter((skill) => skill.kind === "skill");
const pipelines = skills.filter((skill) => skill.kind === "pipeline");
const startEdit = (skill: Skill | null) => {
setError("");
setConfirmDeleteId(null);
if (skill) {
setEditingId(skill.id);
setForm({
name: skill.name,
description: skill.description,
triggers: skill.triggers.join("、"),
instructions: skill.instructions,
});
} else {
setEditingId("new");
setForm({ name: "", description: "", triggers: "", instructions: "" });
}
};
const submitForm = () => {
if (!form.name.trim()) {
setError("请填写技能名称");
return;
}
if (!form.instructions.trim()) {
setError("技能指令不能为空：写清这个技能让模型怎么做事");
return;
}
save.mutate();
};

const rowActions = (skill: Skill) => (
<span className="flex shrink-0 items-center gap-1">
<button
type="button"
aria-label={`${skill.enabled ? "停用" : "启用"}技能 ${skill.name}`}
aria-pressed={skill.enabled}
disabled={toggle.isPending}
onClick={() => toggle.mutate(skill)}
className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
skill.enabled
? "bg-[var(--surface-alt)] text-[var(--dim)] hover:text-[var(--text)]"
: "text-[var(--faint)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
}`}
>
{skill.enabled ? "已启用" : "已停用"}
</button>
{skill.kind === "skill" && (
<button
type="button"
aria-label={`编辑技能 ${skill.name}`}
onClick={() => startEdit(skill)}
className="rounded-full px-2.5 py-1 text-xs font-medium text-[var(--dim)] transition-colors hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
>
编辑
</button>
)}
{confirmDeleteId === skill.id ? (
<>
<button
type="button"
aria-label={`取消删除 ${skill.name}`}
disabled={remove.isPending}
onClick={() => setConfirmDeleteId(null)}
className="rounded-full px-2.5 py-1 text-xs font-medium text-[var(--dim)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50"
>
取消
</button>
<button
type="button"
aria-label={`确认删除 ${skill.name}`}
disabled={remove.isPending}
onClick={() => remove.mutate(skill.id)}
className="rounded-full bg-[var(--danger)] px-2.5 py-1 text-xs font-medium text-[var(--bg)] transition-opacity hover:opacity-85 disabled:opacity-50"
>
确认删除
</button>
</>
) : (
<button
type="button"
aria-label={`删除 ${skill.name}`}
onClick={() => setConfirmDeleteId(skill.id)}
className="rounded-full px-2.5 py-1 text-xs font-medium text-[var(--faint)] transition-colors hover:text-[var(--danger)]"
>
删除
</button>
)}
</span>
);

return (
<section
id="skills-card"
aria-label="技能包"
className="rounded-[20px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm"
>
<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
<h3 className="font-display text-lg font-semibold">技能包</h3>
<span className="text-xs text-[var(--faint)]">
{methodSkills.filter((skill) => skill.enabled).length} 个启用中
</span>
<button
type="button"
aria-label="新增技能"
onClick={() => startEdit(null)}
className="ml-auto shrink-0 rounded-full border border-[var(--border)] px-3 py-1.5 text-[13px] font-medium transition-colors hover:bg-[var(--surface-alt)]"
>
新增技能
</button>
</div>
<p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
给外部模型挂的做事方法：发送时按触发词自动匹配加载（输入框上方预览可见），也可
/skill 名称 手动指定。四个 Muse 自带完整技能、不需要装；生图座位不加载。
</p>
{error && (
<p role="alert" className="mt-2 text-sm text-[var(--danger)]">
{error}
</p>
)}
<div className="mt-3 divide-y divide-[var(--border)]">
{methodSkills.map((skill) => (
<div key={skill.id} className="py-3 first:pt-1 last:pb-0">
<div className="flex items-start gap-2">
<div className="min-w-0 flex-1">
<p className="flex flex-wrap items-baseline gap-x-2 text-[15px] font-medium">
<span className={skill.enabled ? "" : "text-[var(--faint)]"}>
{skill.name}
</span>
{skill.isBuiltin && (
<span className="rounded-full bg-[var(--surface-alt)] px-1.5 py-px text-[10px] font-normal text-[var(--dim)]">
内置
</span>
)}
</p>
{skill.description && (
<p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">
{skill.description}
</p>
)}
{skill.triggers.length > 0 && (
<p className="mt-1 text-xs leading-relaxed text-[var(--faint)]">
触发词：{skill.triggers.join(" · ")}
</p>
)}
</div>
{rowActions(skill)}
</div>
{editingId === skill.id && (
<SkillForm
form={form}
setForm={setForm}
saving={save.isPending}
onSubmit={submitForm}
onCancel={() => setEditingId(null)}
/>
)}
</div>
))}
{methodSkills.length === 0 && (
<p className="py-3 text-sm text-[var(--dim)]">
还没有技能。点「新增技能」写一个，或等内置技能种入。
</p>
)}
</div>
{editingId === "new" && (
<SkillForm
form={form}
setForm={setForm}
saving={save.isPending}
onSubmit={submitForm}
onCancel={() => setEditingId(null)}
/>
)}
<div className="mt-5 border-t border-[var(--border)] pt-4">
<h4 className="text-sm font-semibold">流水线模板</h4>
<p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
把常用的接力句式存下来复用：在输入框写好接力后，预览处点「存为模板」；使用时填回输入框，改好主题再发。
</p>
{pipelines.length === 0 ? (
<p className="mt-2 text-[13px] text-[var(--faint)]">还没有存过模板。</p>
) : (
<div className="mt-2 divide-y divide-[var(--border)]">
{pipelines.map((skill) => (
<div key={skill.id} className="flex items-start gap-2 py-2.5">
<div className="min-w-0 flex-1">
<p className="text-sm font-medium">
<span className={skill.enabled ? "" : "text-[var(--faint)]"}>
{skill.name}
</span>
</p>
<p className="mt-0.5 truncate text-[13px] text-[var(--dim)]">
{skill.pipelineTemplate}
</p>
</div>
<button
type="button"
aria-label={`使用流水线模板 ${skill.name}，填回输入框`}
disabled={!skill.enabled}
onClick={() => onUsePipeline(skill)}
className="shrink-0 rounded-full bg-[var(--text)] px-3 py-1.5 text-xs font-medium text-[var(--bg)] transition-opacity hover:opacity-85 disabled:opacity-40"
>
使用
</button>
{rowActions(skill)}
</div>
))}
</div>
)}
</div>
</section>
);
}

function SkillForm({
form,
setForm,
saving,
onSubmit,
onCancel,
}: {
form: {
name: string;
description: string;
triggers: string;
instructions: string;
};
setForm: (form: {
name: string;
description: string;
triggers: string;
instructions: string;
}) => void;
saving: boolean;
onSubmit: () => void;
onCancel: () => void;
}) {
return (
<form
className="mt-3 space-y-2.5 rounded-2xl bg-[var(--surface-alt)] p-3.5"
onSubmit={(event) => {
event.preventDefault();
onSubmit();
}}
>
<div className="grid gap-2.5 sm:grid-cols-2">
<label className="block">
<span className="mb-1 block text-xs font-medium text-[var(--dim)]">
名称
</span>
<input
{...FIELDS.saveSkill.name}
aria-label="技能名称"
className={skillInputClass}
placeholder="如 论文写作"
value={form.name}
onChange={(event) => setForm({ ...form, name: event.target.value })}
/>
</label>
<label className="block">
<span className="mb-1 block text-xs font-medium text-[var(--dim)]">
描述（一句话）
</span>
<input
{...FIELDS.saveSkill.description}
aria-label="技能描述"
className={skillInputClass}
placeholder="这个技能帮模型做什么"
value={form.description}
onChange={(event) =>
setForm({ ...form, description: event.target.value })
}
/>
</label>
</div>
<label className="block">
<span className="mb-1 block text-xs font-medium text-[var(--dim)]">
触发词（逗号分隔，消息里出现就自动加载）
</span>
<input
aria-label="技能触发词"
className={skillInputClass}
placeholder="如 论文、文献综述、开题"
value={form.triggers}
onChange={(event) => setForm({ ...form, triggers: event.target.value })}
/>
</label>
<label className="block">
<span className="mb-1 block text-xs font-medium text-[var(--dim)]">
结构化指令（加载时注入模型 system）
</span>
<textarea
{...FIELDS.saveSkill.instructions}
aria-label="技能指令"
className={`${skillInputClass} min-h-[120px] leading-relaxed`}
placeholder="写清做事方法：流程、输出结构、禁忌。越具体，模型执行得越稳。"
value={form.instructions}
onChange={(event) =>
setForm({ ...form, instructions: event.target.value })
}
/>
</label>
<div className="flex gap-2">
<button
type="submit"
aria-label="保存技能"
disabled={saving}
className="rounded-full bg-[var(--text)] px-4 py-2 text-sm font-medium text-[var(--bg)] transition-opacity hover:opacity-85 disabled:opacity-50"
>
{saving ? "保存中…" : "保存技能"}
</button>
<button
type="button"
aria-label="取消编辑技能"
onClick={onCancel}
className="rounded-full px-3 py-2 text-sm font-medium text-[var(--dim)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]"
>
取消
</button>
</div>
</form>
);
}

// ---- 自主讨论设置面板 ---------------------------------------------
// 选成员/话题/轮数/预算，总管主持：开场定题分角色，第一轮并行
// 独立、之后轮流交锋，每轮主持人短评判定收敛，终局总结+表态。
// 预估公式与服务端 estimateDiscussionTokens 同一份（改一处改两处）。

const DISCUSSION_ROLE_DEFS: { role: string; keywords: string[] }[] = [
  { role: "证据派", keywords: ["查资料", "搜索", "研究", "证据", "资讯"] },
  { role: "怀疑派", keywords: ["风险", "审查", "安全", "挑错", "评审"] },
  { role: "实操派", keywords: ["执行", "落地", "工程", "实操", "动手"] },
  { role: "逻辑派", keywords: ["推理", "代码", "逻辑", "数学", "分析"] },
  { role: "乐观派", keywords: ["创意", "发散", "想象", "机会"] },
  { role: "成本派", keywords: ["成本", "财务", "算账", "价格"] },
  { role: "用户派", keywords: ["中文", "表达", "沟通", "用户", "体验"] },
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

function previewDiscussionRoles(
  participants: Member[],
): Record<number, string> {
  const used = new Set<string>();
  const roles: Record<number, string> = {};
  for (const member of participants) {
    const haystack = `${member.name} ${member.role}`;
    const matched = DISCUSSION_ROLE_DEFS.find(
      (def) =>
        !used.has(def.role) &&
        def.keywords.some((keyword) => haystack.includes(keyword)),
    );
    const role =
      matched?.role ??
      DISCUSSION_ROLE_FALLBACK.find((entry) => !used.has(entry)) ??
      "实操派";
    used.add(role);
    roles[member.id] = role;
  }
  return roles;
}

function estimateDiscussionTokensPreview(
  memberCount: number,
  rounds: number,
  baseContextTokens: number,
): number {
  let total = baseContextTokens + 1500;
  for (let round = 1; round <= rounds; round += 1) {
    const speechInput =
      baseContextTokens + (round - 1) * memberCount * 550 + 900;
    total += memberCount * (speechInput + 700);
    total += baseContextTokens + round * memberCount * 550 + 1200;
  }
  total += baseContextTokens + rounds * memberCount * 550 + 2500;
  total +=
    memberCount * (baseContextTokens + rounds * memberCount * 550 + 300);
  return Math.round(total);
}

export function DiscussionSheet({
  members,
  sessionId,
  toolsEnabled,
  baseContextTokens,
  initialTopic,
  materials = [],
  onClose,
  onStarted,
}: {
  members: Member[];
  sessionId: number;
  toolsEnabled: boolean;
  baseContextTokens: number;
  initialTopic: string;
  materials?: { id: number; label: string }[];
  onClose: () => void;
  onStarted: () => void;
}) {
  const eligible = members.filter(
    (member) =>
      member.kind === "ai" &&
      !member.isHost &&
      member.enabled &&
      member.requestKind !== "image" &&
      member.connectionStatus !== "pending",
  );
  const [topic, setTopic] = useState(initialTopic);
  const [selectedIds, setSelectedIds] = useState<number[]>(() => {
    const preferred = ["Gemini", "GLM", "DeepSeek", "OpenAI"]
      .map((name) =>
        eligible.find(
          (member) =>
            member.name.includes(name) && member.requestKind !== "image",
        ),
      )
      .filter((member): member is Member => Boolean(member))
      .map((member) => member.id);
    const unique = [...new Set(preferred)];
    return unique.length >= 2
      ? unique.slice(0, 4)
      : eligible.slice(0, 3).map((member) => member.id);
  });
  const [contextScope, setContextScope] = useState<"topic" | "full">("topic");
  const [materialIds, setMaterialIds] = useState<number[]>([]);
  const [rounds, setRounds] = useState(3);
  const [tokenBudget, setTokenBudget] = useState(300000);
  const [maxMinutes, setMaxMinutes] = useState(20);
  const [error, setError] = useState("");
  const start = useMutation({
    mutationFn: () =>
      api.startDiscussion({
        sessionId,
        topic: topic.trim(),
        memberIds: selectedIds,
        rounds,
        tokenBudget,
        maxMinutes,
        contextScope,
        materialMessageIds: contextScope === "topic" ? materialIds : [],
      }),
    onSuccess: () => {
      onStarted();
      onClose();
    },
    onError: (mutationError) =>
      setError(
        mutationError instanceof Error
          ? mutationError.message
          : "讨论没能开启，请再试一次",
      ),
  });
  const participants = eligible.filter((member) =>
    selectedIds.includes(member.id),
  );
  const roles = previewDiscussionRoles(participants);
  const estimated = estimateDiscussionTokensPreview(
    Math.max(participants.length, 1),
    rounds,
    contextScope === "full"
      ? Math.min(30000, baseContextTokens)
      : materialIds.length * 800,
  );
  const vendor = (member: Member) =>
    member.name === "智谱 GLM" ? "GLM" : member.name;
  const chipClass = (active: boolean) =>
    `rounded-full px-3 py-1.5 text-[13px] font-medium transition-colors ${
      active
        ? "bg-[var(--text)] text-[var(--bg)]"
        : "bg-[var(--surface-alt)] text-[var(--dim)] hover:text-[var(--text)]"
    }`;
  return (
    <Sheet label="开启自主讨论" onClose={onClose}>
      <h2 className="font-display text-xl font-semibold">开启自主讨论</h2>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        总管主持：开场定题、按特长分视角角色；第一轮各自独立发言，
        之后轮流点名反驳补充；每轮主持人短评共识与分歧、判定是否
        收敛；最后结构化总结，成员逐个表态。你可随时插话、提前
        结束或加一轮。
      </p>
      <label className="mt-4 block">
        <span className="text-[13px] font-medium text-[var(--dim)]">
          讨论话题
        </span>
        <textarea
          {...FIELDS.startDiscussion.topic}
          autoFocus
          aria-label="讨论话题"
          rows={2}
          value={topic}
          onChange={(event) => setTopic(event.target.value)}
          placeholder="比如：如何短时间赚钱？给我能落地的路径和风险"
          className="mt-1.5 w-full resize-y rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-3.5 py-2.5 text-[15px] leading-relaxed outline-none placeholder:text-[var(--faint)] focus:border-[var(--border-strong)]"
        />
      </label>
      <p className="mt-4 text-[13px] font-medium text-[var(--dim)]">上下文范围（实际范围会记录在这场讨论上）</p>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        <button type="button" aria-label="讨论范围仅话题和选定材料" aria-pressed={contextScope === "topic"} onClick={() => setContextScope("topic")} className={chipClass(contextScope === "topic")}>
          仅话题 + 选定材料 + 本场发言
        </button>
        <button type="button" aria-label="讨论范围完整会话" aria-pressed={contextScope === "full"} onClick={() => setContextScope("full")} className={chipClass(contextScope === "full")}>
          完整会话（本次明确选择）
        </button>
      </div>
      {contextScope === "topic" && materials.length > 0 && (
        <>
          <p className="mt-3 text-[13px] font-medium text-[var(--dim)]">选定材料（可选，勾了才带进讨论）</p>
          <div className="mt-1.5 space-y-1">
            {materials.map((material) => {
              const active = materialIds.includes(material.id);
              return (
                <button key={material.id} type="button" aria-label={`${active ? "取消材料" : "选为材料"} ${material.label}`} aria-pressed={active}
                  onClick={() => setMaterialIds((prev) => active ? prev.filter((id) => id !== material.id) : [...prev, material.id])}
                  className={`block w-full truncate rounded-xl px-3 py-2 text-left text-[13px] ${active ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface-alt)] text-[var(--dim)] hover:text-[var(--text)]"}`}>
                  {active ? "✓ " : ""}{material.label}
                </button>
              );
            })}
          </div>
        </>
      )}
      {contextScope === "full" && (
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--warn)]">完整会话会把本会话历史与摘要发给每位参与成员，只对这一场生效。</p>
      )}
      <p className="mt-4 text-[13px] font-medium text-[var(--dim)]">
        参与成员（2–6 位，总管主持不下场）
      </p>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {eligible.map((member) => {
          const active = selectedIds.includes(member.id);
          return (
            <button
              key={member.id}
              type="button"
              aria-label={`${active ? "取消选择" : "选择"} ${vendor(member)} 参加讨论`}
              aria-pressed={active}
              onClick={() =>
                setSelectedIds((prev) =>
                  active
                    ? prev.filter((id) => id !== member.id)
                    : prev.length >= 6
                      ? prev
                      : [...prev, member.id],
                )
              }
              className={chipClass(active)}
            >
              {vendor(member)}
              {active && roles[member.id] ? (
                <span className="ml-1 opacity-70">· {roles[member.id]}</span>
              ) : null}
            </button>
          );
        })}
      </div>
      {eligible.length < 2 && (
        <p className="mt-2 text-sm text-[var(--warn)]">
          可参加的成员不足两位，先在指挥台接入或启用成员。
        </p>
      )}
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <p className="text-[13px] font-medium text-[var(--dim)]">轮数</p>
          <div className="mt-1.5 flex gap-1.5">
            {[2, 3, 4, 5].map((value) => (
              <button
                key={value}
                type="button"
                aria-label={`讨论 ${value} 轮`}
                aria-pressed={rounds === value}
                onClick={() => setRounds(value)}
                className={chipClass(rounds === value)}
              >
                {value} 轮
              </button>
            ))}
          </div>
        </div>
        <div>
          <p className="text-[13px] font-medium text-[var(--dim)]">
            token 上限
          </p>
          <div className="mt-1.5 flex gap-1.5">
            {[150000, 300000, 600000].map((value) => (
              <button
                key={value}
                type="button"
                aria-label={`token 上限 ${Math.round(value / 1000)}k`}
                aria-pressed={tokenBudget === value}
                onClick={() => setTokenBudget(value)}
                className={chipClass(tokenBudget === value)}
              >
                {Math.round(value / 1000)}k
              </button>
            ))}
          </div>
        </div>
        <div>
          <p className="text-[13px] font-medium text-[var(--dim)]">
            时长上限
          </p>
          <div className="mt-1.5 flex gap-1.5">
            {[10, 20, 30].map((value) => (
              <button
                key={value}
                type="button"
                aria-label={`时长上限 ${value} 分钟`}
                aria-pressed={maxMinutes === value}
                onClick={() => setMaxMinutes(value)}
                className={chipClass(maxMinutes === value)}
              >
                {value} 分钟
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="mt-4 rounded-2xl bg-[var(--surface-alt)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
        预估约 {Math.round(estimated / 1000)}k token（
        {participants.length} 位 × {rounds} 轮 + 主持人开场/短评/总结 +
        表态{toolsEnabled ? "；联网已开，查证轮次可能更高" : ""}）。
        触到上限会暂停派发新回合（已派发的正常结算），可追加预算继续或提前转总结，不会无限烧。
        {toolsEnabled
          ? "联网已开：关键主张要求带来源，总结标注猜测与待查证。"
          : "联网未开：无把握的主张会标「猜测/待查证」；想让他们查证，先开输入框旁的「联网」。"}
      </p>
      {error && (
        <p role="alert" className="mt-3 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
      <div className="mt-5 flex gap-2">
        <button
          type="button"
          aria-label="开始这场自主讨论"
          disabled={start.isPending}
          onClick={() => {
            if (!topic.trim()) {
              setError("先写讨论话题");
              return;
            }
            if (selectedIds.length < 2) {
              setError("至少选两位参与成员");
              return;
            }
            setError("");
            start.mutate();
          }}
          className="flex-1 rounded-full bg-[var(--text)] py-2.5 text-[15px] font-medium text-[var(--bg)] transition-opacity hover:opacity-85 disabled:opacity-50"
        >
          {start.isPending ? "开场中…" : "开始讨论"}
        </button>
        <button
          type="button"
          aria-label="取消开启讨论"
          onClick={onClose}
          className="rounded-full border border-[var(--border)] px-5 py-2.5 text-[15px] font-medium transition-colors hover:bg-[var(--surface-alt)]"
        >
          取消
        </button>
      </div>
    </Sheet>
  );
}

// ---- 计划编辑器（第二轮审查 06/07）：手动拆步、排序、成员、
// 模型、工具、技能、上下文范围、预计产物、预算；保存递增配置
// 版本并回到待确认，执行按确认版本快照派发。不做 AI 自动拆解。
export type Plan = State["plans"][number];
type PlanStepDraft = {
  id: number | null;
  title: string;
  instruction: string;
  memberIds: number[];
  toolsEnabled: boolean;
  expectedOutput: string;
  modelSelections: Record<string, string>;
  skillId: number | null;
  skillAuto: boolean;
  contextScope: "full" | "member" | "question";
  attachmentIds: number[];
  quotes: { messageId: number; senderName: string; excerpt: string }[];
  done: boolean;
  locked: boolean;
  partial: boolean;
  status: string;
  outputMode: "reuse" | "rerun" | null;
  baseInput: string;
  legacyUndecided: boolean;
  successfulMemberIds: number[];
};
// 输入变化判定与服务端同口径（第六轮审查）：模型只比较仍保留
// 且已有成功成果的成员，只换/移除失败成员不算变化、可直接保存。
function planStepInputChanged(step: PlanStepDraft): boolean {
  if (!step.baseInput) return false;
  let base: {
    instruction: string; modelSelections: Record<string, string>;
    toolsEnabled: boolean; skillId: number | null; contextScope: string;
    attachmentIds: number[]; quoteIds: number[]; expectedOutput: string;
  };
  try { base = JSON.parse(step.baseInput) as typeof base; } catch { return true; }
  const filterModels = (selections: Record<string, string>) => Object.fromEntries(
    Object.entries(selections).filter(([id]) =>
      step.memberIds.includes(Number(id)) && step.successfulMemberIds.includes(Number(id))),
  );
  return JSON.stringify({ ...base, modelSelections: filterModels(base.modelSelections ?? {}) })
    !== JSON.stringify({
      instruction: step.instruction, modelSelections: filterModels(step.modelSelections),
      toolsEnabled: step.toolsEnabled, skillId: step.skillId,
      contextScope: step.contextScope, attachmentIds: step.attachmentIds,
      quoteIds: step.quotes.map((q) => q.messageId), expectedOutput: step.expectedOutput,
    });
}
export function PlanEditor({
  plan,
  members,
  skills,
  onClose,
  onSaved,
}: {
  plan: Plan;
  members: Member[];
  skills: Skill[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const eligible = members.filter((m) => m.kind === "ai" && !m.hidden);
  // 打开编辑器时的版本与表单一起固定（第四轮审查 P0-2）：后台
  // 刷新拿到另一端新版本时，本地旧稿绝不带新版本号提交。
  const [baseVersion, setBaseVersion] = useState(plan.configVersion);
  const [baseSnapshot, setBaseSnapshot] = useState(() => JSON.stringify({
    title: plan.title, budgetTokens: plan.budgetTokens,
    steps: plan.steps.map((st) => ({
      id: st.id, title: st.title, instruction: st.instruction, memberIds: st.memberIds,
      modelSelections: st.modelSelections ?? {}, toolsEnabled: st.toolsEnabled,
      skillId: st.skillId ?? null, contextScope: st.contextScope,
      attachmentIds: st.attachmentIds ?? [], expectedOutput: st.expectedOutput,
    })),
  }));
  const draftStepsOf = (source: Plan): PlanStepDraft[] =>
    source.steps.map((st) => ({
      id: st.id,
      title: st.title,
      instruction: st.instruction,
      memberIds: st.memberIds,
      toolsEnabled: st.toolsEnabled,
      expectedOutput: st.expectedOutput,
      modelSelections: st.modelSelections ?? {},
      skillId: st.skillId ?? null,
      skillAuto: st.skillAuto ?? true,
      contextScope: (["full", "member", "question"].includes(st.contextScope)
        ? st.contextScope
        : "full") as PlanStepDraft["contextScope"],
      attachmentIds: st.attachmentIds ?? [],
      quotes: st.quotes ?? [],
      done: st.status === "done" || st.status === "skipped",
      locked: ["done", "skipped", "running"].includes(st.status),
      partial: st.replyMessageIds.length > 0 && !["done", "skipped", "running"].includes(st.status),
      status: st.status,
      outputMode: null,
      baseInput: JSON.stringify({
        instruction: st.instruction, modelSelections: st.modelSelections ?? {},
        toolsEnabled: st.toolsEnabled, skillId: st.skillId ?? null,
        contextScope: (["full", "member", "question"].includes(st.contextScope) ? st.contextScope : "full"),
        attachmentIds: st.attachmentIds ?? [],
        quoteIds: (st.quotes ?? []).map((q) => q.messageId), expectedOutput: st.expectedOutput,
      }),
      legacyUndecided: !(st.outputMode ?? "") && (st.error ?? "").includes("旧产出仍复用"),
      successfulMemberIds: st.successfulMemberIds ?? [],
    }));
  const [title, setTitle] = useState(plan.title);
  const [budget, setBudget] = useState(
    plan.budgetTokens !== null ? String(Math.round(plan.budgetTokens / 1000)) : "",
  );
  const [steps, setSteps] = useState<PlanStepDraft[]>(() => draftStepsOf(plan));
  const remoteChanged = plan.configVersion !== baseVersion;
  const remoteDiffs = (() => {
    if (!remoteChanged) return [] as string[];
    const base = JSON.parse(baseSnapshot) as {
      title: string; budgetTokens: number | null;
      steps: { id: number; title: string; instruction: string; memberIds: number[]; modelSelections: Record<string, string>; toolsEnabled: boolean; skillId: number | null; contextScope: string; attachmentIds: number[]; expectedOutput: string }[];
    };
    const diffs: string[] = [];
    if (base.title !== plan.title) diffs.push(`标题「${base.title}」→「${plan.title}」`);
    if (base.budgetTokens !== plan.budgetTokens) diffs.push(`计划预算 ${base.budgetTokens === null ? "未设" : `${Math.round(base.budgetTokens / 1000)}k`} → ${plan.budgetTokens === null ? "未设" : `${Math.round(plan.budgetTokens / 1000)}k`}`);
    if (base.steps.length !== plan.steps.length) diffs.push(`步骤数 ${base.steps.length} → ${plan.steps.length}`);
    plan.steps.forEach((st, index) => {
      const old = base.steps.find((entry) => entry.id === st.id);
      if (!old) { diffs.push(`第 ${index + 1} 步是另一端新增的`); return; }
      const fields: string[] = [];
      if (old.instruction !== st.instruction) fields.push("指令");
      if (JSON.stringify(old.memberIds) !== JSON.stringify(st.memberIds)) fields.push("成员");
      if (JSON.stringify(old.modelSelections) !== JSON.stringify(st.modelSelections ?? {})) fields.push("模型");
      if (old.toolsEnabled !== st.toolsEnabled) fields.push("工具");
      if (old.skillId !== (st.skillId ?? null)) fields.push("技能");
      if (old.contextScope !== st.contextScope) fields.push("上下文范围");
      if (JSON.stringify(old.attachmentIds) !== JSON.stringify(st.attachmentIds ?? [])) fields.push("材料");
      if (old.expectedOutput !== st.expectedOutput) fields.push("预计产物");
      if (fields.length > 0) diffs.push(`第 ${index + 1} 步改了${fields.join("、")}`);
    });
    return diffs.length > 0 ? diffs : ["配置版本已变化"];
  })();
  const loadLatest = () => {
    setBaseVersion(plan.configVersion);
    setBaseSnapshot(JSON.stringify({
      title: plan.title, budgetTokens: plan.budgetTokens,
      steps: plan.steps.map((st) => ({
        id: st.id, title: st.title, instruction: st.instruction, memberIds: st.memberIds,
        modelSelections: st.modelSelections ?? {}, toolsEnabled: st.toolsEnabled,
        skillId: st.skillId ?? null, contextScope: st.contextScope,
        attachmentIds: st.attachmentIds ?? [], expectedOutput: st.expectedOutput,
      })),
    }));
    setTitle(plan.title);
    setBudget(plan.budgetTokens !== null ? String(Math.round(plan.budgetTokens / 1000)) : "");
    setSteps(draftStepsOf(plan));
    setError("");
  };
  const [error, setError] = useState("");
  // 服务端判定仍需二选一时（技能自动解析等前端无法预判的变化）
  // 返回步骤 ID，页面展开该步选项、草稿保留（第六轮审查）。
  const [forcedChoiceStepId, setForcedChoiceStepId] = useState<number | null>(null);
  const save = useMutation({
    mutationFn: () =>
      api.updatePlan({
        planId: plan.id,
        expectedConfigVersion: baseVersion,
        title: title.trim() || plan.title,
        budgetTokens: budget.trim() === "" ? null : Math.max(0, Math.round(Number(budget) * 1000)),
        steps: steps.map(({ done: _done, locked: _locked, partial: _partial, status: _status, baseInput: _baseInput, legacyUndecided: _legacy, successfulMemberIds: _successful, ...rest }) => rest),
      }),
    onSuccess: () => {
      onSaved();
      onClose();
    },
    onError: (e) => {
      const message = e instanceof Error ? e.message : "计划没保存，请再试一次";
      const forced = message.match(/^OUTPUT_CHOICE_REQUIRED:(\d+):\d+\s*/);
      if (forced) {
        setForcedChoiceStepId(Number(forced[1]));
        setError(`${message.slice(forced[0].length)}（已展开该步选项，本地草稿保留）`);
      } else {
        setError(message);
      }
    },
  });
  const patch = (index: number, part: Partial<PlanStepDraft>) =>
    setSteps((prev) => prev.map((st, i) => (i === index ? { ...st, ...part } : st)));
  const move = (index: number, delta: number) =>
    setSteps((prev) => {
      const next = [...prev];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      if (next[index]?.locked || next[target]?.locked) return prev;
      const [item] = next.splice(index, 1);
      if (item) next.splice(target, 0, item);
      return next;
    });
  const chip = (active: boolean) =>
    `rounded-full px-2.5 py-1 text-[12.5px] font-medium transition-colors ${active ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface-alt)] text-[var(--dim)] hover:text-[var(--text)]"}`;
  const inputClass =
    "w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[14px] leading-relaxed outline-none focus:border-[var(--border-strong)]";
  return (
    <Sheet label="编辑计划" onClose={onClose}>
      <h2 className="font-display text-xl font-semibold">编辑计划</h2>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        保存后回到待确认（配置 v{baseVersion} → v{baseVersion + 1}），确认的成员、模型、工具、技能、上下文范围与材料就是执行时用的那一份。已结算、已跳过与正在执行的步骤锁定保留、不会重复执行；部分成功步骤按最新成员名单重算待执行：换人只派新人，移除失败成员且成果齐全直接结算；改指令/模型/材料且已有成功产出时，要先选保留旧成果只补未完成、或按新指令重跑全部成员。
      </p>
      {remoteChanged && (
        <div role="alert" className="mt-3 rounded-2xl bg-[var(--warn-bg)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--warn)]">
          另一端已保存新配置（v{baseVersion} → v{plan.configVersion}：{remoteDiffs.join("；")}）。你的本地编辑稿已保留、不会被覆盖，保存已暂停，避免旧稿带新版本号提交。
          <button type="button" aria-label="放弃本地编辑稿，载入另一端最新计划配置" onClick={loadLatest} className="ml-2 font-medium underline underline-offset-2">
            放弃本地稿，载入最新版
          </button>
        </div>
      )}
      {plan.saving && !remoteChanged && (
        <p role="status" className="mt-3 rounded-2xl bg-[var(--surface-alt)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
          计划正在另一端保存中，保存完成前确认与再次保存都会被拦截，稍后刷新看清新配置。
        </p>
      )}
      {plan.savingStale && !remoteChanged && (
        <p role="alert" className="mt-3 rounded-2xl bg-[var(--warn-bg)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--warn)]">
          上次保存中断未发布（步骤可能已暂存、已发布版本仍是旧配置）。请在这里核对步骤后重新保存发布，不要直接确认旧卡。
        </p>
      )}
      <label className="mt-4 block">
        <span className="text-[13px] font-medium text-[var(--dim)]">计划标题</span>
        <input {...FIELDS.updatePlan.title} aria-label="计划标题" value={title} onChange={(e) => setTitle(e.target.value)} className={`${inputClass} mt-1.5`} />
      </label>
      <label className="mt-3 block">
        <span className="text-[13px] font-medium text-[var(--dim)]">
          计划预算（k token，留空=不设计划上限，会话预算仍约束；会话预算 {plan.sessionBudgetTokens !== null ? `${Math.round(plan.sessionBudgetTokens / 1000)}k、已用约 ${Math.round(plan.sessionUsedTokens / 1000)}k` : "未设"}）
        </span>
        <input aria-label="计划预算千 token" inputMode="numeric" value={budget} onChange={(e) => setBudget(e.target.value.replace(/[^\d]/g, ""))} placeholder="留空不设" className={`${inputClass} mt-1.5`} />
      </label>
      <div className="mt-4 space-y-3">
        {steps.map((step, index) => (
          <div key={index} className="rounded-2xl border border-[var(--border)] px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-semibold">第 {index + 1} 步{step.status === "running" ? "（正在执行，锁定）" : step.done ? (step.status === "skipped" ? "（已跳过，保留）" : "（已结算，保留；产出未自动验收）") : step.partial ? "（已有成功产出：按最新名单只补未成功成员；改输入需选旧成果处置）" : ""}</span>
              <span className="flex-1" />
              {!step.locked && (
                <>
                  <button type="button" aria-label={`第 ${index + 1} 步上移`} onClick={() => move(index, -1)} className={chip(false)}>上移</button>
                  <button type="button" aria-label={`第 ${index + 1} 步下移`} onClick={() => move(index, 1)} className={chip(false)}>下移</button>
                  <button type="button" aria-label={`删除第 ${index + 1} 步`} disabled={steps.length <= 1} onClick={() => setSteps((prev) => prev.filter((_, i) => i !== index))} className={`${chip(false)} disabled:opacity-50`}>删步</button>
                </>
              )}
            </div>
            <input {...FIELDS.updatePlan.steps.title} aria-label={`第 ${index + 1} 步标题`} disabled={step.locked} value={step.title} onChange={(e) => patch(index, { title: e.target.value })} className={`${inputClass} mt-2 disabled:opacity-60`} />
            <textarea {...FIELDS.updatePlan.steps.instruction} aria-label={`第 ${index + 1} 步指令`} disabled={step.locked} rows={3} value={step.instruction} onChange={(e) => patch(index, { instruction: e.target.value })} className={`${inputClass} mt-2 resize-y disabled:opacity-60`} />
            <p className="mt-2 text-[12.5px] font-medium text-[var(--dim)]">成员（只派确认成员，不自动改派）</p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {eligible.map((member) => {
                const active = step.memberIds.includes(member.id);
                return (
                  <button key={member.id} type="button" disabled={step.locked} aria-label={`${active ? "取消" : "选择"} ${member.name} 执行第 ${index + 1} 步`} aria-pressed={active}
                    onClick={() => patch(index, { memberIds: active ? step.memberIds.filter((id) => id !== member.id) : [...step.memberIds, member.id] })}
                    className={`${chip(active)} disabled:opacity-60`}>
                    {member.name}{member.enabled ? "" : "（停用）"}
                  </button>
                );
              })}
            </div>
            {step.memberIds.map((id) => {
              const member = eligible.find((m) => m.id === id);
              const options = member?.modelOptions.filter((o) => o.enabled) ?? [];
              if (!member || options.length === 0) return null;
              return (
                <label key={id} className="mt-2 flex items-center gap-2 text-[13px] text-[var(--dim)]">
                  {member.name} 模型
                  <select aria-label={`${member.name} 第 ${index + 1} 步模型`} disabled={step.locked}
                    value={step.modelSelections[String(id)] ?? member.selectedModel}
                    onChange={(e) => patch(index, { modelSelections: { ...step.modelSelections, [String(id)]: e.target.value } })}
                    className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[13px] text-[var(--text)]">
                    {options.map((o) => (
                      <option key={o.modelName} value={o.modelName}>{o.label || o.modelName}</option>
                    ))}
                  </select>
                </label>
              );
            })}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <button type="button" disabled={step.locked} aria-label={`第 ${index + 1} 步工具${step.toolsEnabled ? "关" : "开"}`} aria-pressed={step.toolsEnabled} onClick={() => patch(index, { toolsEnabled: !step.toolsEnabled })} className={`${chip(step.toolsEnabled)} disabled:opacity-60`}>
                工具{step.toolsEnabled ? "开" : "关"}
              </button>
              {(["full", "member", "question"] as const).map((scope) => (
                <button key={scope} type="button" disabled={step.locked} aria-label={`第 ${index + 1} 步上下文 ${scope === "full" ? "完整会话" : scope === "member" ? "仅相关" : "仅问题"}`} aria-pressed={step.contextScope === scope} onClick={() => patch(index, { contextScope: scope })} className={`${chip(step.contextScope === scope)} disabled:opacity-60`}>
                  {scope === "full" ? "完整会话" : scope === "member" ? "仅相关" : "仅问题"}
                </button>
              ))}
              {(() => {
                const rank = { question: 0, member: 1, full: 2 } as const;
                const planScope = (["full", "member", "question"].includes(plan.contextScope) ? plan.contextScope : "full") as keyof typeof rank;
                return rank[step.contextScope] > rank[planScope] ? (
                  <span role="alert" className="rounded-full bg-[var(--warn-bg)] px-2.5 py-1 text-[12.5px] font-medium text-[var(--warn)]">范围比计划原定（{planScope === "full" ? "完整会话" : planScope === "member" ? "仅相关" : "仅问题"}）更宽，会带更多历史</span>
                ) : null;
              })()}
              <select aria-label={`第 ${index + 1} 步技能`} disabled={step.locked} value={step.skillId ?? ""}
                onChange={(e) => patch(index, { skillId: e.target.value ? Number(e.target.value) : null, skillAuto: e.target.value ? false : true })}
                className="rounded-full border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[13px] text-[var(--text)]">
                <option value="">技能自动匹配</option>
                {skills.filter((sk) => sk.kind === "skill" && sk.enabled).map((sk) => (
                  <option key={sk.id} value={sk.id}>{sk.name}</option>
                ))}
              </select>
            </div>
            {(step.attachmentIds.length > 0 || step.quotes.length > 0) && (
              <p className="mt-2 text-[12.5px] text-[var(--dim)]">绑定材料：附件 {step.attachmentIds.length} 个 · 引用 {step.quotes.length} 条（确认后本步携带）</p>
            )}
            <input {...FIELDS.updatePlan.steps.expectedOutput} aria-label={`第 ${index + 1} 步预计产物`} disabled={step.locked} value={step.expectedOutput} onChange={(e) => patch(index, { expectedOutput: e.target.value })} placeholder="预计产物（交付物）" className={`${inputClass} mt-2 disabled:opacity-60`} />
            {step.partial && !step.locked && (step.legacyUndecided || planStepInputChanged(step) || (step.id !== null && forcedChoiceStepId === step.id)) && (
              <div role="group" aria-label={`第 ${index + 1} 步旧成果处置`} className="mt-2 rounded-xl bg-[var(--warn-bg)] px-3 py-2">
                <p className="text-[12.5px] leading-relaxed text-[var(--warn)]">指令/模型/材料已改且已有成功产出，保存前选一种处置（随新版本保存，确认卡会明示）：</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  <button type="button" aria-label={`第 ${index + 1} 步保留旧成果，只补未完成成员`} aria-pressed={step.outputMode === "reuse"}
                    onClick={() => patch(index, { outputMode: "reuse" })} className={chip(step.outputMode === "reuse")}>
                    保留旧成果，只补未完成
                  </button>
                  <button type="button" aria-label={`第 ${index + 1} 步按新指令重新执行全部成员`} aria-pressed={step.outputMode === "rerun"}
                    onClick={() => patch(index, { outputMode: "rerun" })} className={chip(step.outputMode === "rerun")}>
                    按新指令重跑全部成员
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
      <button type="button" aria-label="手动加一步" disabled={steps.length >= 12}
        onClick={() => setSteps((prev) => {
          const last = prev[prev.length - 1];
          const inheritedScope = (["full", "member", "question"].includes(plan.contextScope) ? plan.contextScope : last?.contextScope ?? "full") as PlanStepDraft["contextScope"];
          return [...prev, { id: null, title: `第 ${prev.length + 1} 步`, instruction: "", memberIds: last?.memberIds ?? [], toolsEnabled: last?.toolsEnabled ?? false, expectedOutput: "结论先行，交付物单独成块可直接取用", modelSelections: last?.modelSelections ?? {}, skillId: null, skillAuto: true, contextScope: inheritedScope, attachmentIds: [], quotes: [], done: false, locked: false, partial: false, status: "draft", outputMode: null, baseInput: "", legacyUndecided: false, successfulMemberIds: [] }];
        })}
        className="mt-3 rounded-full border border-[var(--border)] px-4 py-2 text-[13.5px] font-medium hover:bg-[var(--surface-alt)] disabled:opacity-50">
        + 手动加一步
      </button>
      {error && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{error}</p>}
      <div className="mt-5 flex gap-2">
        <button type="button" aria-label="保存计划编辑" disabled={save.isPending || remoteChanged}
          onClick={() => {
            if (steps.some((st) => !st.title.trim() || !st.instruction.trim() || st.memberIds.length === 0)) {
              setError("每步都要有标题、指令和至少一位成员");
              return;
            }
            const undecided = steps.findIndex((st) => st.partial && !st.locked && !st.outputMode
              && (st.legacyUndecided || planStepInputChanged(st) || (st.id !== null && forcedChoiceStepId === st.id)));
            if (undecided >= 0) {
              setError(`第 ${undecided + 1} 步改了输入且已有成功产出：请先选「保留旧成果，只补未完成」或「按新指令重跑全部成员」再保存`);
              return;
            }
            setError("");
            save.mutate();
          }}
          className="flex-1 rounded-full bg-[var(--text)] py-2.5 text-[15px] font-medium text-[var(--bg)] disabled:opacity-50">
          {save.isPending ? "保存中…" : remoteChanged ? "另一端已改版，保存已暂停" : "保存并回到待确认"}
        </button>
        <button type="button" aria-label="取消编辑计划" onClick={onClose} className="rounded-full border border-[var(--border)] px-5 py-2.5 text-[15px] font-medium hover:bg-[var(--surface-alt)]">取消</button>
      </div>
    </Sheet>
  );
}
