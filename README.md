# CY与AI伙伴们（cy-ai-roundtable）

多会话 AI 群聊 + 指挥台的 Muse 空间源码快照：多个 Muse 账号经自托管 Muse Hub 直连，
外部模型（DeepSeek / GLM / OpenAI / Gemini 及生图座位）API 直连，未配置 Key 时由总管中转兜底。

## 本仓库包含

- `client/` React 客户端源码（不含二进制头像资源）
- `server/` 服务端 actions / schema / Hub 与工具层源码
- `drizzle/` 数据库迁移（仅结构与历史迁移，不含数据库本身）
- `tests/` 零付费专项断言脚本（迁移 / MP4 / 残余状态机 / 媒体加载）
- `space.json`、`package.json`、`bun.lock` 等空间配置

## 本仓库不包含

- 数据库（`app.db`）、附件与 blobs、审计产物、构建产物
- 二进制头像（`client/src/assets/*.webp`、`icon.webp`）——文本快照推送不支持二进制
- 任何密钥、Hub 配置与真实 Hub 地址：源码中的 Hub 默认地址已脱敏为
  `https://your-hub.example.com`，部署时在指挥台填入自己的 Hub 地址与管理员密码
- `DATA-PLAN.md`（含本地溯源信息，不随源码同步）

## 最近同步内容

媒体加载优化：MSE 边下边播（初始化段 + 前几段到齐即播，缓冲态不回海报）、
action 分块 4 路并行保序拼装、看过的视频/图片/海报存本机 IndexedDB 持久缓存
（200MB LRU，指挥台可看占用可清空，不可用时静默降级内存缓存）、
非 Apple 端直链渐进先播失败转 Blob；新增 `client/src/mediaStore.ts` 与
`tests/check-media.mjs` 专项断言。
