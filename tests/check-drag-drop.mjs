// 专项断言：整窗拖放上传加固（2026-12-21，Wang 实测拖 docx
// 无投放层、松不开）。从 App.tsx 抽出 isFileDrag / pickDropEffect
// 原文执行断言，并核对监听挂载方式与替代路径（粘贴/加号）。
// 运行：bun tests/check-drag-drop.mjs
import { readFileSync } from "node:fs";

const app = readFileSync(
  new URL("../client/src/App.tsx", import.meta.url),
  "utf8",
);

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};

// ---- 抽出纯逻辑原文（仅剥类型标注）执行 ----
const start = app.indexOf("const isFileDrag");
const end = app.indexOf("const onDragEnter", start);
assert(start > 0 && end > start, "App.tsx 含 isFileDrag/pickDropEffect 定义");
const logic = app
  .slice(start, end)
  .replace("(event: DragEvent): boolean", "(event)")
  .replace('(dt: DataTransfer): DataTransfer["dropEffect"]', "(dt)");
const canDropFilesRef = { current: true };
const { isFileDrag, pickDropEffect } = new Function(
  "canDropFilesRef",
  `${logic}; return { isFileDrag, pickDropEffect };`,
)(canDropFilesRef);

const drag = (types, items = []) => ({ dataTransfer: { types, items } });
assert(isFileDrag(drag(["Files"])) === true, 'types=["Files"] 是文件拖拽');
assert(isFileDrag(drag(["files"])) === true, 'types=["files"] 小写也认');
assert(
  isFileDrag(drag(["text/uri-list"], [{ kind: "file" }])) === true,
  "items 里有 kind=file 也认",
);
assert(isFileDrag(drag([])) === true, "types 为空按文件拖拽处理（webview 不报 types）");
assert(
  isFileDrag(drag(["text/plain", "text/html"])) === false,
  "纯文本拖拽不拦截（仍可拖进输入框）",
);
assert(isFileDrag({ dataTransfer: null }) === false, "无 dataTransfer 不拦截");

assert(pickDropEffect({ effectAllowed: "all" }) === "copy", "effectAllowed=all → copy");
assert(
  pickDropEffect({ effectAllowed: "copyMove" }) === "copy",
  "effectAllowed=copyMove → copy",
);
assert(
  pickDropEffect({ effectAllowed: "move" }) === "move",
  "effectAllowed=move → move（写死 copy 会被浏览器拒绝 drop）",
);
assert(pickDropEffect({ effectAllowed: "link" }) === "link", "effectAllowed=link → link");
canDropFilesRef.current = false;
assert(
  pickDropEffect({ effectAllowed: "all" }) === "none",
  "指挥台/无会话时 dropEffect=none",
);
canDropFilesRef.current = true;

// ---- 挂载方式与替代路径 ----
for (const name of ["dragenter", "dragover", "dragleave", "drop", "dragend", "paste"]) {
  assert(
    app.includes(`window.addEventListener("${name}"`) &&
      app.includes("capture: true"),
    `${name} 挂 window 捕获阶段`,
  );
}
assert(
  app.includes("pointer-events-none fixed inset-0 z-[90]"),
  "投放层 pointer-events-none，不挡 drop",
);
assert(app.includes("松开上传到当前会话"), "投放层文案在");
assert(
  app.includes("拖放没拿到文件"),
  "drop 无文件时如实报错并给替代路径，不静默吞掉",
);
assert(
  app.includes(".doc,.docx,.xls,.xlsx,.ppt,.pptx"),
  "加号 accept 含 docx 等办公文档（Wang 拖的正是 docx）",
);
assert(
  !app.includes("event.clipboardData.files"),
  "输入框 onPaste 已移除，粘贴只走整窗一条路径（不重复上传）",
);

console.log(`\n全部 ${passed} 条断言通过`);

// ---- 2026-12-21 第二轮：投放层心跳 + 粘贴替代明示 ----
assert(app.includes("setTimeout(() => setDragOver(false), 3000)"), "投放层心跳 3 秒（静止拖拽不熄层）");
assert(app.includes("复制文件后") && app.includes("⌘V"), "输入框旁明示 ⌘V 粘贴文件替代路径");
assert(app.includes("重置 Hub 频道映射"), "会话菜单有重置 Hub 频道映射入口");
console.log(`\n第二轮断言通过（累计 ${passed} 条）`);
