// 专项断言：2026-12-21 执行三号带音频连败三轮。
// 音频误称原图、连环自动重试、一键重置会话映射。
// 运行：bun tests/check-hub-failure.mjs
import { readFileSync } from "node:fs";
const actions = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
let passed = 0;
const assert = (cond, msg) => { if (!cond) throw new Error(`断言失败：${msg}`); passed += 1; console.log(`ok ${passed} - ${msg}`); };

assert(actions.includes("fileDelivery: {"), "派发结果按图片/音频/视频分开计数");
assert(actions.includes("个音频文件") && actions.includes("个视频文件"), "交付文案按类型（音频不称原图）");
assert(!actions.includes("imageDeliveredCount"), "旧图片计数变量已移除");
assert(actions.includes('attachment.kind === "image"'), "图片交付说明只含图片（音频不混入）");
assert(actions.includes("priorFailures.length < 1"), "自动重试最多一次");
assert(actions.includes("generationMs < 2 * 60_000"), "生成数分钟才失败不自动重试");
assert(actions.includes("!hasMediaAttachment"), "带音视频附件不自动重试");
assert(actions.includes("为避免重复烧额度不再自动重试"), "失败说明给可执行下一步");
assert(actions.includes("resetHubSessionChannel"), "有一键重置 Hub 会话频道映射动作");
assert(actions.includes("rt-session-${session.id}-r${generation}"), "重置后新频道用新 slug（真换频道）");
assert(actions.includes("hub-retired-channels"), "旧频道保留对账（迟到回复划界）");
assert(actions.includes("空间里的历史消息原样保留"), "重置不丢空间历史并明示");
console.log(`\n全部 ${passed} 条断言通过`);
