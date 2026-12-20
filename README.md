# CY与AI伙伴们（cy-ai-roundtable）

多模型 AI 圆桌空间的源码快照：多会话群聊 + 指挥台。多个 Muse 成员经自托管
Hub 直连，外部模型（DeepSeek / GLM / OpenAI / Gemini 及生图座位）API 直连流式
输出，没填 Key 时由总管中转兜底；含链式接力、自主讨论、Skills、联网工具、
按成员的单独上下文账本等。

这是 Muse web artifact（TypeScript）的源码，运行依赖 Muse 空间运行时
（`@hatch/space-sdk`），不能脱离该运行时直接部署。

## 目录

- `client/` — React 前端（`src/App.tsx` 主界面、`src/features.tsx` 功能组件）
- `server/src/` — 服务端 actions、Hub 客户端、特权层、工具与 Skills
- `drizzle/` — 数据库迁移（仅结构与必要的清理语句）
- `space.json` — 空间元数据
- `tests/` — 固定断言脚本（迁移 journal 递增/旧库续跑、MP4 转封装边界、残余项专项断言）

## 本快照不含

- 数据库（`app.db`）：会话、消息、成员、Key 密文、Hub 配置都在其中，不进 git
- 附件与生成图（`blobs/`）、审计截图、构建产物、`node_modules`
- 二进制图片资产（`client/src/assets/*.webp` 头像、`icon.webp`）：快照推送
  只支持 UTF-8 文本，需要时从空间源目录另行补传
- `DATA-PLAN.md`（运营记录，非代码）

## 脱敏

- 代码中无硬编码密钥：API Key / Hub 密码均在运行时填写、加密存数据库。
- `server/src/hub.ts` 的 `HUB_DEFAULT_BASE_URL` 已改为占位
  `https://your-hub.example.com`，真实 Hub 地址只存在数据库配置里。
