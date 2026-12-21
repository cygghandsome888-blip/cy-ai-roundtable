// 专项断言：Hub 直链流式播放小范围测试 + 直连延迟统计
// （2026-12-20）。零付费、不真实派发：只查源码纪律——
// 票据鉴权（管理员 JWT 不进 URL/前端）、默认关、失败回退、
// 空间侧 64MB 上限（Hub 服务端 10MB 硬编码回 413 如实报错）、
// blob 引用上传绕特权传输层载荷上限、探针只读。
// 运行：bun tests/check-hub-stream.mjs
import { readFileSync } from "node:fs";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const actions = read("server/src/actions.ts");
const hub = read("server/src/hub.ts");
const privileged = read("server/src/privileged.ts");
const app = read("client/src/App.tsx");

// 票据：只走 download purpose，URL 只带 ticket 不带 token
assert(hub.includes('body: { purpose: "download" }'), "签票只用 download purpose");
assert(hub.includes("?ticket=${encodeURIComponent(ticket)}"), "直链只带短时效票据");
assert(!hub.includes("token=${"), "不用旧 ?token= 管理员 JWT 进 URL");

// prepare：空间侧 64MB 上限、映射去重、blob 引用上传
assert(actions.includes("HUB_UPLOAD_MAX_BYTES = 64 * 1024 * 1024"), "空间侧上传 64MB 上限在服务端校验");
assert(hub.includes("result.status === 413"), "Hub 服务端 10MB 硬编码 413 如实说明");
assert(actions.includes("hub-stream-test:v1"), "同步映射存 app_meta 去重");
assert(actions.includes("blobRef: {"), "视频同步走 blob 引用上传");
assert(privileged.includes("readSpaceBlobBytes"), "hubUpload 按 blobKey 直接读文件");
assert(privileged.includes("ECONNRESET"), "传输层载荷上限根因有记录");

// 探针：只读、无 Authorization、路径钉死 /api/media/
assert(privileged.includes('url.pathname.startsWith("/api/media/")'), "探针只允许 Hub 媒体路径");
assert(actions.includes("probeHubStreamTest"), "三路探针动作存在");
assert(actions.includes("noTicketStatus"), "探针含无票据拒绝验证");

// 前端：默认关（点按钮才进）、失败/超时回退、续票恢复进度
assert(app.includes("Hub 直链测试"), "播放器有直链测试入口");
assert(app.includes("prepareHubStreamTest"), "点击才同步+签票，默认不走直链");
assert(app.includes("已自动回退原播放链"), "直链失败自动回退现状阶梯");
assert(app.includes("hubResumeTimeRef"), "票据过期续票恢复播放进度");
assert(!app.includes("ticket="), "前端不拼票据 URL，只用服务端返回的直链");

// 直连延迟统计：只读现有记录、缺口如实标注
assert(actions.includes("auditDirectLatency"), "直连延迟统计动作存在");
assert(actions.includes("首字延迟（TTFT）没有记录"), "TTFT 缺口如实标注不编造");

console.log(`\n${passed} 条断言全过`);
