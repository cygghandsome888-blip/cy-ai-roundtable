// 成员回复里的「选项按钮」：Muse 原生选项 widget 不在回复文本
// 里（2026-12-21 实证：执行三号在自己会话发了正文+三个选项
// 按钮，经 Hub 同步进空间只剩正文，入库 content 里没有选项、
// 也没有 widget token——选项在 Hub 转发时就丢了，空间无从
// 恢复）。约定成员改用可解析的文本格式：回复末尾空一行写
// 「选项：」，逐行「- 选项文本」（2–6 个）。空间解析后在气泡
// 里渲染成同款虚线框按钮，Wang 点选即以他的身份把选项文本
// 发回同一会话、同一成员。原生数据若哪天带上选项（Hub meta
// 的 options/choices/buttons 等字段，或正文里的 widget token），
// 入库时归一化成同一文本格式，渲染与上下文口径一致。
// 本模块纯函数，前端（@space/server/replyOptions）与后端共用
// 同一份解析，避免两边口径漂移。

export const OPTION_RULE_TEXT =
  "需要 Wang 在几个选项里选一个时，不要用原生选项按钮/widget（空间同步不到、他看不见），在回复末尾空一行写「选项：」，逐行列「- 选项文本」（2–6 个、每条一句话、写成 Wang 点选后发回的原话，如「- 先不发，开始做 D2」）；空间会渲染成可点按钮，他点选后以他的消息发回给你。";

const WIDGET_TOKEN_RE = /\[\[(?:hatch_widget|widget):[^\]]+\]\]/g;

export function stripWidgetTokens(content: string): string {
  return content
    .replace(WIDGET_TOKEN_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function hasWidgetToken(content: string): boolean {
  return /\[\[(?:hatch_widget|widget):[^\]]+\]\]/.test(content);
}

const OPTION_HEADER_RE =
  /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:选项|下一步选项|可选操作|请选择|请选一个|你选一个|选一个)(?:\*\*)?\s*[:：]\s*(.*)$/;
const OPTION_LINE_RE =
  /^\s*(?:[-*•·]|\d{1,2}\s*[.、)）])\s*(.+?)\s*$/;

function cleanOptionText(raw: string): string {
  return raw
    .trim()
    .replace(/^\*\*(.+)\*\*$/, "$1")
    .replace(/^`(.+)`$/, "$1")
    .trim();
}

// 解析回复末尾的选项块。严格口径防误判普通清单：必须有
// 「选项：」类标题行、标题之后到文末每一行都是选项行
// （允许空行）、2–6 个、每条 ≤100 字；标题在代码块里不算。
export function parseReplyOptions(
  content: string,
): { body: string; options: string[] } | null {
  const text = stripWidgetTokens(content);
  if (!text) return null;
  const lines = text.split("\n");
  // 从文末往前找标题行：标题之后的非空行必须全是选项行。
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const header = OPTION_HEADER_RE.exec(lines[i] ?? "");
    if (!header) continue;
    // 标题落在未闭合代码块里（前面奇数个 ```）不解析。
    const fencesBefore = lines
      .slice(0, i)
      .filter((line) => /^\s*```/.test(line)).length;
    if (fencesBefore % 2 === 1) return null;
    const options: string[] = [];
    const firstInline = cleanOptionText(header[1] ?? "");
    if (firstInline) options.push(firstInline);
    let valid = true;
    for (const line of lines.slice(i + 1)) {
      if (!line.trim()) continue;
      const match = OPTION_LINE_RE.exec(line);
      if (!match) {
        valid = false;
        break;
      }
      options.push(cleanOptionText(match[1] ?? ""));
    }
    if (!valid) return null;
    const deduped = [...new Set(options.filter(Boolean))];
    if (deduped.length < 2 || deduped.length > 6) return null;
    if (deduped.some((option) => option.length > 100)) return null;
    return {
      body: lines.slice(0, i).join("\n").trim(),
      options: deduped,
    };
  }
  return null;
}

export function formatOptionsBlock(options: string[]): string {
  return `选项：\n${options.map((option) => `- ${option}`).join("\n")}`;
}

const NATIVE_OPTION_KEYS = new Set([
  "options",
  "choices",
  "buttons",
  "actions",
  "quick_replies",
  "quickreplies",
  "reply_options",
  "replyoptions",
  "suggested_replies",
  "suggestedreplies",
  "widget_options",
  "option_buttons",
]);

function optionTextOf(item: unknown): string {
  if (typeof item === "string") return cleanOptionText(item);
  if (!item || typeof item !== "object") return "";
  const record = item as Record<string, unknown>;
  for (const key of ["label", "text", "title", "value", "content", "name"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return cleanOptionText(value);
    }
  }
  return "";
}

// 从 Hub 消息 meta 里防御性提取原生选项（字段名未实证，Hub
// 目前不带；哪天带上 options/choices/buttons 等数组就自动
// 归一化）。审批类 interactions 不碰——那是审批中心的事，
// 不能变成点选发文本。只认 2–6 条、每条 ≤100 字的数组。
export function extractNativeOptions(meta: unknown): string[] {
  const found: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (found.length > 0 || depth > 4 || !value || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (found.length > 0) return;
      if (NATIVE_OPTION_KEYS.has(key.toLowerCase()) && Array.isArray(entry)) {
        const options = [
          ...new Set(entry.map(optionTextOf).filter(Boolean)),
        ];
        if (
          options.length >= 2 &&
          options.length <= 6 &&
          options.every((option) => option.length <= 100)
        ) {
          found.push(...options);
          return;
        }
      }
      visit(entry, depth + 1);
    }
  };
  visit(meta, 0);
  return found;
}

// 入库归一化：摘掉 widget token；原生选项（meta 提取）补成
// 文本选项块；只有 token 没有选项数据时如实标注（成员以为
// 按钮已显示，Wang 实际看不到，不能无声消失）。已有文本
// 选项块的不重复追加。
export function normalizeReplyContent(
  content: string,
  nativeOptions?: string[],
): string {
  const hadToken = hasWidgetToken(content);
  const stripped = stripWidgetTokens(content);
  if (parseReplyOptions(stripped)) return stripped;
  const native = [
    ...new Set((nativeOptions ?? []).map(cleanOptionText).filter(Boolean)),
  ].filter((option) => option.length <= 100);
  if (native.length >= 2 && native.length <= 6) {
    return stripped
      ? `${stripped}\n\n${formatOptionsBlock(native)}`
      : formatOptionsBlock(native);
  }
  if (hadToken) {
    const note =
      "（成员这条回复带了原生选项按钮，空间没收到选项内容、显示不出来；请直接打字回复，或让成员用「选项：」逐行重发。）";
    return stripped ? `${stripped}\n\n${note}` : note;
  }
  return stripped;
}
