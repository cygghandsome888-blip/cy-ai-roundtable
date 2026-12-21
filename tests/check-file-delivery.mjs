// 专项断言：原图文件端到端交付（2026-12-20）。
// 零付费、不真实派发：只测文件本体需求判定 + 源码纪律
// （第三方转交自动化已删、hubctl fetch 命令在派发文本里）。
// 运行：bun tests/check-file-delivery.mjs
import { readFileSync } from "node:fs";
import { needsImageFileBody } from "../server/src/actions.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};

// 明确需要文件本体 -> 强指令下载校验
for (const text of [
  "@Muse 执行三号 以这张原图为参考生成一版视频",
  "按参考图改图，脸不要变",
  "把原图下载到工作区校验 sha256",
  "根据这张图生图",
  "用 hubctl fetch 取附件",
]) {
  assert(needsImageFileBody(text) === true, `需要文件本体：${text}`);
}
// 普通看图聊天 -> 不触发转交
for (const text of [
  "@Muse 执行三号 你觉得这张图怎么样",
  "评价一下这个构图",
  "这张截图里报错是什么意思",
  "",
]) {
  assert(needsImageFileBody(text) === false, `普通看图不触发：${text || "(空)"}`);
}

const actions = readFileSync(
  new URL("../server/src/actions.ts", import.meta.url),
  "utf8",
);
const hub = readFileSync(new URL("../server/src/hub.ts", import.meta.url), "utf8");
assert(!actions.includes("roundtable-file-transfer"), "旧转交自动化 dedupeKey 已删");
assert(!actions.includes("任何人凭链接可下载"), "不再生成任何人凭链接下载的分享链接");
assert(actions.includes("hubctl.py fetch"), "派发文本带 hubctl fetch 命令");
assert(actions.includes("禁止把文件上传到任何第三方文件托管"), "派发/身份文档明令禁止第三方托管");
assert(hub.includes("/hubctl-status") && hub.includes("/hubctl-repair"), "hubctl 就绪检查+自动安装走 Hub 管理端点");
assert(actions.includes("redeliverHubImageFiles"), "补发动作存在");
console.log(`全部 ${passed} 条断言通过`);
